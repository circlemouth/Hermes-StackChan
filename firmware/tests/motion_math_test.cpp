/*
 * SPDX-FileCopyrightText: 2026 M5Stack Technology CO LTD
 *
 * SPDX-License-Identifier: MIT
 */
#include <cmath>
#include <cstdlib>
#include <iostream>
#include <stackchan/motion/motion_math.h>
#include <stackchan/motion/pitch_stall_guard.h>

namespace {

using stackchan::motion::MotionAngles;
using stackchan::motion::calculateNormalizedLookAngles;
using stackchan::motion::calculatePointLookAngles;
using stackchan::motion::mapNormalizedValueToAngle;

void expectEqual(int actual, int expected, const char* label)
{
    if (actual != expected) {
        std::cerr << label << ": expected " << expected << ", got " << actual << '\n';
        std::exit(1);
    }
}

void expectAngles(MotionAngles actual, MotionAngles expected, const char* label)
{
    expectEqual(actual.yaw, expected.yaw, label);
    expectEqual(actual.pitch, expected.pitch, label);
}

void testNormalizedMapping()
{
    expectEqual(mapNormalizedValueToAngle(-1.0f, -1280, 1280), -1280, "normalized min");
    expectEqual(mapNormalizedValueToAngle(0.0f, -1280, 1280), 0, "normalized center");
    expectEqual(mapNormalizedValueToAngle(1.0f, -1280, 1280), 1280, "normalized max");
    expectEqual(mapNormalizedValueToAngle(2.0f, -1280, 1280), 1280, "normalized clamp high");
    expectEqual(mapNormalizedValueToAngle(-2.0f, 30, 870), 30, "normalized clamp low");
}

void testNormalizedLookAngles()
{
    expectAngles(
        calculateNormalizedLookAngles(0.5f, -0.5f, -1280, 1280, 30, 870),
        MotionAngles{640, 240},
        "normalized look"
    );
}

void testPointLookAngles()
{
    expectAngles(calculatePointLookAngles(1.0f, 0.0f, 0.0f), MotionAngles{0, 0}, "point forward");
    expectAngles(calculatePointLookAngles(0.0f, 1.0f, 0.0f), MotionAngles{900, 0}, "point left");
    expectAngles(calculatePointLookAngles(0.0f, -1.0f, 0.0f), MotionAngles{-900, 0}, "point right");

    MotionAngles diagonal = calculatePointLookAngles(1.0f, 1.0f, 1.0f);
    expectEqual(diagonal.yaw, 450, "point diagonal yaw");
    expectEqual(diagonal.pitch, 352, "point diagonal pitch");
}

void testPitchStallLimits()
{
    using stackchan::motion::PitchStallGuard;
    PitchStallGuard guard(0, 1000);
    expectEqual(guard.sampleDue(49), false, "not before interval");
    expectEqual(guard.sampleDue(50), true, "sample due");
    expectEqual(guard.sampleDue(51), false, "rate limited");

    expectEqual(guard.observe(800, 700, -350, 0), false, "initial high current");
    expectEqual(guard.observe(800, 701, -350, 0), false, "single confirmation");
    expectEqual(guard.observe(800, 700, -350, 0), true, "confirmed upper stop");
    expectEqual(guard.clampTarget(800), 700, "upper limit learned");
    expectEqual(guard.clampTarget(600), 600, "can retreat");

    expectEqual(guard.observe(500, 630, 0, -1), false, "reverse baseline");
    expectEqual(guard.observe(500, 630, 0, -151), false, "load rising");
    expectEqual(guard.observe(500, 630, 0, -301), true, "confirmed lower stop");
    expectEqual(guard.clampTarget(500), 630, "lower limit learned");
    expectEqual(guard.clampTarget(900), 700, "upper limit retained");

    guard = PitchStallGuard(0, 1000); // Same reset used after zero calibration.
    expectEqual(guard.clampTarget(500), 500, "lower limit reset");
    expectEqual(guard.clampTarget(900), 900, "upper limit reset");
}

void testPitchStallRejectsFalsePositives()
{
    stackchan::motion::PitchStallGuard guard(0, 1000);
    // Seed a stationary, heavily loaded position one sample short of a stop.
    auto prime = [&] {
        guard.clearEvidence();
        expectEqual(guard.observe(800, 700, 0, 650), false, "baseline");
        expectEqual(guard.observe(800, 700, 0, 650), false, "one spike");
    };
    auto fresh = [&] {
        expectEqual(guard.observe(800, 700, 0, 650), false, "fresh evidence required");
        expectEqual(guard.clampTarget(800), 800, "no premature limit");
    };
    prime();
    expectEqual(guard.observe(800, -1, 350, 650), false, "invalid position");
    fresh();
    prime();
    expectEqual(guard.observe(800, 700, 350, 1024), false, "invalid load encoding");
    fresh();
    prime();
    expectEqual(guard.observe(800, 703, 350, 650), false, "servo moving");
    fresh();
    prime();
    expectEqual(guard.observe(707, 700, 350, 650), false, "target almost reached");
    fresh();
    prime();
    expectEqual(guard.observe(600, 700, 350, 650), false, "direction changed");
    fresh();
    prime();
    expectEqual(guard.observe(800, 700, 0, 0), false, "low strain breaks confirmation sequence");
    fresh();
    prime();
    expectEqual(guard.sampleDue(500), true, "sample after idle");
    fresh();
}

}  // namespace

int main()
{
    testNormalizedMapping();
    testNormalizedLookAngles();
    testPointLookAngles();
    testPitchStallLimits();
    testPitchStallRejectsFalsePositives();
    return 0;
}
