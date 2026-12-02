/* SPDX-License-Identifier: MIT */
#pragma once

#include <algorithm>
#include <cstdint>
#include <cstdlib>

namespace stackchan::motion {

// Volatile raw travel limits; create a fresh guard when the zero is recalibrated.
class PitchStallGuard {
public:
    PitchStallGuard(int minimum, int maximum) : low(minimum), high(maximum) {}

    int clampTarget(int raw) const { return std::clamp(raw, low, high); }

    bool sampleDue(uint32_t now)
    {
        const uint32_t elapsed = now - last_tick;
        if (elapsed < 50) return false;
        if (elapsed > 200) clearEvidence(); // Don't combine observations across idle periods.
        last_tick = now;
        return true;
    }

    void clearEvidence() { last_direction = confirmations = 0; }

    // Call only with values decoded from one complete feedback packet. Signed
    // current/load (including -1) express direction, not transport status.
    bool observe(int target, int pos, int current, int load)
    {
        if (pos != clampTarget(pos) || load < -1023 || load > 1023 || current < -32767 || current > 32767) {
            clearEvidence();
            return false;
        }
        const int delta = clampTarget(target) - pos;
        if (std::abs(delta) < 8) {
            clearEvidence();
            return false;
        }
        const int direction = delta > 0 ? 1 : -1;
        current = std::abs(current);
        load = std::abs(load);
        const bool stuck = last_direction == direction && std::abs(pos - last_pos) <= 1;
        const bool strained = current >= 350 || current - last_current >= 80 || load >= 650 || load - last_load >= 150;
        confirmations = stuck && strained ? confirmations + 1 : 0;
        last_direction = direction;
        last_pos = pos;
        last_current = current;
        last_load = load;
        if (confirmations < 2) return false;

        if (direction > 0) high = pos;
        else low = pos;
        clearEvidence();
        return true;
    }

private:
    int low, high;
    uint32_t last_tick = 0;
    int last_direction = 0, confirmations = 0;
    int last_pos = 0, last_current = 0, last_load = 0;
};

} // namespace stackchan::motion
