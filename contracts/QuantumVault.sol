// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {HashSig} from "./HashSig.sol";

/// @title QuantumVault: holds ETH and tokens that only a hash-based key can move.
/// @notice There is no owner address. msg.sender is never checked, so no ECDSA key has any
///         power here: anyone may relay a signed action, and only the signature authorises it.
/// @dev    Rules the signer must follow off-chain: never sign two different actions with the
///         same one-time key. If a signed action is abandoned, skip that key.
contract QuantumVault {
    uint256 public constant LAST_LEAF = (1 << HashSig.HEIGHT) - 1; // reserved for rotation

    uint8 internal constant KIND_ETH = 0;
    uint8 internal constant KIND_TOKEN = 1;
    uint8 internal constant KIND_ROTATE = 2;

    bytes32 public pubSeed;
    bytes32 public root;
    uint64 public epoch; // bumps on every rotation
    uint64 public nextLeaf; // lowest one-time key still usable in this epoch

    uint256 private _entered = 1;

    event Executed(uint64 indexed epoch, uint256 indexed leaf, uint8 kind, address token, address to, uint256 amount);
    event Rotated(uint64 indexed newEpoch, bytes32 pubSeed, bytes32 root);

    error BadSignature();
    error LeafUsed();
    error LeafReserved();
    error BadAction();
    error TransferFailed();
    error Reentered();

    constructor(bytes32 pubSeed_, bytes32 root_) {
        if (root_ == bytes32(0)) revert BadAction();
        pubSeed = pubSeed_;
        root = root_;
    }

    receive() external payable {}

    /// @notice The digest a signer must sign for an action. Bound to chain, vault, epoch and leaf.
    function actionDigest(
        uint64 epoch_,
        uint256 leaf,
        uint8 kind,
        address token,
        address to,
        uint256 amount,
        bytes32 newPubSeed,
        bytes32 newRoot
    ) public view returns (bytes32) {
        return keccak256(
            abi.encode(
                "QuantumVault.v1", block.chainid, address(this), epoch_, leaf, kind, token, to, amount, newPubSeed, newRoot
            )
        );
    }

    /// @notice Send ETH (kind 0), send a token (kind 1) or rotate to a new key (kind 2).
    function execute(
        uint8 kind,
        address token,
        address to,
        uint256 amount,
        bytes32 newPubSeed,
        bytes32 newRoot,
        uint256 leaf,
        bytes32[67] calldata sig,
        bytes32[8] calldata proof
    ) external {
        if (_entered != 1) revert Reentered();
        _entered = 2;

        if (leaf < nextLeaf) revert LeafUsed();
        // The last key can only rotate, so a vault can never run out of keys with funds inside.
        if (leaf == LAST_LEAF && kind != KIND_ROTATE) revert LeafReserved();

        uint64 epoch_ = epoch;
        bytes32 digest = actionDigest(epoch_, leaf, kind, token, to, amount, newPubSeed, newRoot);
        if (HashSig.recoverRoot(pubSeed, digest, leaf, sig, proof) != root) revert BadSignature();

        // Effects before any external call.
        nextLeaf = uint64(leaf + 1);

        if (kind == KIND_ETH) {
            if (to == address(0)) revert BadAction();
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else if (kind == KIND_TOKEN) {
            if (to == address(0) || token.code.length == 0) revert BadAction();
            (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
            if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
        } else if (kind == KIND_ROTATE) {
            if (newRoot == bytes32(0)) revert BadAction();
            pubSeed = newPubSeed;
            root = newRoot;
            epoch = epoch_ + 1;
            nextLeaf = 0;
            emit Rotated(epoch_ + 1, newPubSeed, newRoot);
        } else {
            revert BadAction();
        }

        emit Executed(epoch_, leaf, kind, token, to, amount);
        _entered = 1;
    }
}
