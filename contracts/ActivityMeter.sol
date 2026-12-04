// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

/// @title ActivityMeter: tells every Sleeve contract whether the platform has gone quiet.
/// @notice A day counts as active once the platform's fees that day reach THRESHOLD.
///         The platform is quiet when no day has been active for QUIET_DAYS in a row.
///         Unclaimed fees, research shares and the alarm bounty only become reclaimable then.
contract ActivityMeter {
    uint256 public constant THRESHOLD = 0.05 ether;
    uint256 public constant QUIET_DAYS = 14;

    address public immutable deployer;
    address public recorder; // the fee router; set once, then fixed forever

    uint64 public lastActiveDay; // day number (timestamp / 1 days) of the last active day
    uint64 public currentDay;
    uint256 public currentDayFees;

    event RecorderSet(address recorder);
    event ActiveDay(uint64 day);

    error NotAllowed();
    error AlreadySet();

    constructor() {
        deployer = msg.sender;
        lastActiveDay = uint64(block.timestamp / 1 days); // a new platform starts as active
    }

    function setRecorder(address recorder_) external {
        if (msg.sender != deployer) revert NotAllowed();
        if (recorder != address(0) || recorder_ == address(0)) revert AlreadySet();
        recorder = recorder_;
        emit RecorderSet(recorder_);
    }

    /// @notice Called by the fee router with the platform fee it just collected.
    function record(uint256 fee) external {
        if (msg.sender != recorder) revert NotAllowed();
        uint64 today = uint64(block.timestamp / 1 days);
        if (today != currentDay) {
            currentDay = today;
            currentDayFees = 0;
        }
        currentDayFees += fee;
        if (currentDayFees >= THRESHOLD && lastActiveDay != today) {
            lastActiveDay = today;
            emit ActiveDay(today);
        }
    }

    /// @notice True when the last active day is more than QUIET_DAYS ago.
    function isQuiet() public view returns (bool) {
        return block.timestamp / 1 days > uint256(lastActiveDay) + QUIET_DAYS;
    }
}
