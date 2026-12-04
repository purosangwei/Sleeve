// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

/// @title QAlarm: a public, trustless signal that elliptic-curve keys can be broken.
/// @notice The canary address belongs to a public key whose private key nobody has ever known:
///         its x-coordinate is a hash of a fixed tag, checked onchain at deploy. The only way to
///         sign as the canary is to solve the discrete log, which is what a quantum computer would do.
///         The first valid canary signature trips the alarm forever and pays the bounty.
///         Any contract can read `tripped()`.
interface IActivityMeter {
    function isQuiet() external view returns (bool);
}

abstract contract QAlarmBase {
    address public immutable canary;
    /// @notice Where an unclaimed bounty goes once the platform is quiet: the Sleeve QuantumVault.
    ///         No wallet key has any say over the bounty, so a cracked key can't quietly take it
    ///         instead of tripping the alarm.
    address public immutable vault;
    /// @notice The bounty can only be reclaimed once the whole platform has gone quiet.
    IActivityMeter public immutable meter;

    bool public tripped;
    uint64 public trippedAt;

    event Funded(address indexed from, uint256 amount);
    event Tripped(address indexed recipient, uint256 bounty);
    event Withdrawn(address indexed to, uint256 amount);

    error AlreadyTripped();
    error BadCanarySignature();
    error NotQuiet();
    error TransferFailed();
    error BadSetup();

    constructor(address canary_, address vault_, address meter_) {
        if (vault_ == address(0) || meter_.code.length == 0) revert BadSetup();
        canary = canary_;
        vault = vault_;
        meter = IActivityMeter(meter_);
    }

    receive() external payable {
        emit Funded(msg.sender, msg.value);
    }

    /// @notice What the canary must sign. The recipient is inside it, so a copied signature
    ///         cannot be redirected by someone watching the mempool.
    function tripDigest(address recipient) public view returns (bytes32) {
        return keccak256(abi.encode("QAlarm.trip", block.chainid, address(this), recipient));
    }

    function trip(address recipient, uint8 v, bytes32 r, bytes32 s) external {
        if (tripped) revert AlreadyTripped();
        address signer = ecrecover(tripDigest(recipient), v, r, s);
        if (signer == address(0) || signer != canary) revert BadCanarySignature();
        tripped = true;
        trippedAt = uint64(block.timestamp);
        uint256 bounty = address(this).balance;
        emit Tripped(recipient, bounty);
        (bool ok,) = recipient.call{value: bounty}("");
        if (!ok) revert TransferFailed();
    }

    /// @notice Once the platform has been quiet for the meter's full window, the bounty goes back to the Sleeve
    ///         vault. Anyone can call it; the money can only go to the vault. Never after a trip.
    function withdraw() external {
        if (tripped) revert AlreadyTripped();
        if (!meter.isQuiet()) revert NotQuiet();
        uint256 amount = address(this).balance;
        emit Withdrawn(vault, amount);
        (bool ok,) = vault.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }
}

/// @notice Production alarm. The canary is derived and checked here, so no one can swap in a key they know.
contract QAlarm is QAlarmBase {
    uint256 private constant P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F;
    string public constant TAG = "Sleeve canary v1: nothing up our sleeve";
    uint256 public immutable counter;

    error NotOnCurve();

    constructor(uint256 counter_, uint256 y, address vault_, address meter_)
        QAlarmBase(_canary(counter_, y), vault_, meter_)
    {
        counter = counter_;
    }

    /// @notice x = keccak256(TAG, counter) mod p, and (x, y) must be a point on secp256k1.
    function _canary(uint256 counter_, uint256 y) private pure returns (address) {
        uint256 x = uint256(keccak256(abi.encodePacked(TAG, counter_))) % P;
        if (y >= P) revert NotOnCurve();
        uint256 rhs = addmod(mulmod(mulmod(x, x, P), x, P), 7, P);
        if (mulmod(y, y, P) != rhs) revert NotOnCurve();
        return address(uint160(uint256(keccak256(abi.encodePacked(x, y)))));
    }
}
