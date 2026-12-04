// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {HashSig} from "./HashSig.sol";

interface IQAlarm {
    function tripped() external view returns (bool);
}

/// @title KeyRegistry: one hash-based backup key per wallet, shared by every Sleeve contract.
/// @notice Register once and every Sleeve coin, fee balance and claim is covered. Until Q-day
///         nothing changes. When the alarm trips (or a holder locks early), a registered wallet
///         can only act through its hash-based key. Contracts ask this registry to check a
///         signature; the signed message names the contract that asked, so a signature made for
///         one coin can never be used on another.
contract KeyRegistry {
    IQAlarm public immutable alarm;
    uint256 public constant LAST_LEAF = (1 << HashSig.HEIGHT) - 1; // reserved for rotation

    struct QKey {
        bytes32 pubSeed;
        bytes32 root;
        uint64 epoch;
        uint64 nextLeaf;
        bool selfLocked;
    }

    mapping(address => QKey) private _keys;

    event Registered(address indexed holder, bytes32 pubSeed, bytes32 root);
    event Rotated(address indexed holder, uint64 epoch, bytes32 pubSeed, bytes32 root);
    event SelfLocked(address indexed holder);
    event Unlocked(address indexed holder);
    event KeyUsed(address indexed holder, address indexed app, bytes32 action, uint256 leaf);

    error AlarmTripped();
    error AlreadyRegistered();
    error NotRegistered();
    error BadSignature();
    error LeafUsed();
    error LeafReserved();
    error BadAction();

    constructor(address alarm_) {
        if (alarm_.code.length == 0) revert BadAction();
        alarm = IQAlarm(alarm_);
    }

    // ---------------- views ----------------

    function keyOf(address holder) external view returns (QKey memory) {
        return _keys[holder];
    }

    function isRegistered(address holder) external view returns (bool) {
        return _keys[holder].root != bytes32(0);
    }

    /// @notice True when this wallet can only act through its hash-based key.
    function isLocked(address holder) public view returns (bool) {
        QKey storage k = _keys[holder];
        if (k.root == bytes32(0)) return false;
        return k.selfLocked || alarm.tripped();
    }

    /// @notice The 32 bytes a holder signs. `app` is the contract that will check it.
    function digest(address holder, uint64 epoch, uint256 leaf, address app, bytes32 action)
        public
        view
        returns (bytes32)
    {
        return keccak256(abi.encode("Sleeve key v1", block.chainid, address(this), holder, epoch, leaf, app, action));
    }

    function rotateAction(bytes32 newPubSeed, bytes32 newRoot) public pure returns (bytes32) {
        return keccak256(abi.encode("rotate", newPubSeed, newRoot));
    }

    function unlockAction() public pure returns (bytes32) {
        return keccak256(abi.encode("unlock"));
    }

    // ---------------- holder actions ----------------

    /// @notice Register your hash-based key. Once only: after this, only that key can change it.
    ///         Closed after Q-day, so nobody can register a key on a wallet they cracked.
    function register(bytes32 pubSeed, bytes32 root) external {
        if (alarm.tripped()) revert AlarmTripped();
        if (root == bytes32(0)) revert BadAction();
        QKey storage k = _keys[msg.sender];
        if (k.root != bytes32(0)) revert AlreadyRegistered();
        k.pubSeed = pubSeed;
        k.root = root;
        emit Registered(msg.sender, pubSeed, root);
    }

    /// @notice Lock now, before the alarm. Only your hash-based key can unlock it.
    function lockNow() external {
        QKey storage k = _keys[msg.sender];
        if (k.root == bytes32(0)) revert NotRegistered();
        k.selfLocked = true;
        emit SelfLocked(msg.sender);
    }

    /// @notice Called by a Sleeve contract to check a holder's signature over `action`.
    ///         Spends the one-time key. The last key is kept for rotation.
    function consume(address holder, bytes32 action, uint256 leaf, bytes32[67] calldata sig, bytes32[8] calldata proof)
        external
    {
        if (leaf == LAST_LEAF) revert LeafReserved();
        _use(holder, msg.sender, action, leaf, sig, proof);
    }

    /// @notice Move to a new hash-based key. Works with any unused one-time key, including the reserved last one.
    function rotate(
        address holder,
        bytes32 newPubSeed,
        bytes32 newRoot,
        uint256 leaf,
        bytes32[67] calldata sig,
        bytes32[8] calldata proof
    ) external {
        if (newRoot == bytes32(0)) revert BadAction();
        _use(holder, address(this), rotateAction(newPubSeed, newRoot), leaf, sig, proof);
        QKey storage k = _keys[holder];
        k.pubSeed = newPubSeed;
        k.root = newRoot;
        k.epoch += 1;
        k.nextLeaf = 0;
        emit Rotated(holder, k.epoch, newPubSeed, newRoot);
    }

    /// @notice Undo an early lock. Only before Q-day.
    function unlock(address holder, uint256 leaf, bytes32[67] calldata sig, bytes32[8] calldata proof) external {
        if (alarm.tripped()) revert AlarmTripped();
        if (leaf == LAST_LEAF) revert LeafReserved();
        _use(holder, address(this), unlockAction(), leaf, sig, proof);
        _keys[holder].selfLocked = false;
        emit Unlocked(holder);
    }

    function _use(
        address holder,
        address app,
        bytes32 action,
        uint256 leaf,
        bytes32[67] calldata sig,
        bytes32[8] calldata proof
    ) private {
        QKey storage k = _keys[holder];
        bytes32 root = k.root;
        if (root == bytes32(0)) revert NotRegistered();
        if (leaf < k.nextLeaf) revert LeafUsed();
        bytes32 d = digest(holder, k.epoch, leaf, app, action);
        if (HashSig.recoverRoot(k.pubSeed, d, leaf, sig, proof) != root) revert BadSignature();
        k.nextLeaf = uint64(leaf + 1);
        emit KeyUsed(holder, app, action, leaf);
    }
}
