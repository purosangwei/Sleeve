// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

/// @title HashSig: one-time hash-based signatures (Winternitz, w = 16) under a Merkle root.
/// @notice Security rests on keccak256 only. No elliptic curves are involved in verification.
///         Every hash is tweaked with the key's public seed and its exact position, so one
///         hash value can never be reused at another position, leaf or key.
/// @dev    A key is (pubSeed, root). The root commits to 2^HEIGHT one-time keys.
///         Each one-time key signs a 256-bit digest as 64 base-16 digits plus a 3-digit checksum.
library HashSig {
    uint256 internal constant CHAINS = 67; // 64 message digits + 3 checksum digits
    uint256 internal constant HEIGHT = 8; // 256 one-time keys per root

    uint256 private constant T_CHAIN = 0;
    uint256 private constant T_LEAF = 1 << 248;
    uint256 private constant T_NODE = 2 << 248;

    /// @notice Rebuild the Merkle root implied by a signature over `digest` made with one-time key `leaf`.
    /// @return The root this signature is valid for. The caller compares it with the stored root.
    function recoverRoot(
        bytes32 pubSeed,
        bytes32 digest,
        uint256 leaf,
        bytes32[CHAINS] calldata sig,
        bytes32[HEIGHT] calldata proof
    ) internal pure returns (bytes32) {
        require(leaf < (1 << HEIGHT), "leaf range");

        bytes32[CHAINS] memory ends;
        uint256 checksum;
        uint256 d = uint256(digest);

        // Message digits, most significant nibble first.
        for (uint256 i = 0; i < 64; ++i) {
            uint256 digit = (d >> (252 - 4 * i)) & 0xf;
            checksum += 15 - digit;
            ends[i] = _chain(pubSeed, leaf, i, digit, sig[i]);
        }
        // Checksum digits (max 64 * 15 = 960 < 16^3). Stops a forger raising message digits.
        for (uint256 i = 0; i < 3; ++i) {
            uint256 digit = (checksum >> (8 - 4 * i)) & 0xf;
            ends[64 + i] = _chain(pubSeed, leaf, 64 + i, digit, sig[64 + i]);
        }

        bytes32 node = keccak256(abi.encodePacked(pubSeed, bytes32(T_LEAF | leaf), ends));

        uint256 index = leaf;
        for (uint256 level = 0; level < HEIGHT; ++level) {
            bytes32 tweak = bytes32(T_NODE | (level << 32) | (index >> 1));
            if (index & 1 == 0) {
                node = keccak256(abi.encodePacked(pubSeed, tweak, node, proof[level]));
            } else {
                node = keccak256(abi.encodePacked(pubSeed, tweak, proof[level], node));
            }
            index >>= 1;
        }
        return node;
    }

    /// @dev Walk one chain from position `start` to position 15.
    function _chain(bytes32 pubSeed, uint256 leaf, uint256 chain, uint256 start, bytes32 value)
        private
        pure
        returns (bytes32)
    {
        uint256 base = T_CHAIN | (leaf << 16) | (chain << 8);
        assembly ("memory-safe") {
            let ptr := mload(0x40) // scratch beyond the free pointer; nothing is allocated
            mstore(ptr, pubSeed)
            for { let pos := start } lt(pos, 15) { pos := add(pos, 1) } {
                mstore(add(ptr, 0x20), or(base, pos))
                mstore(add(ptr, 0x40), value)
                value := keccak256(ptr, 0x60)
            }
        }
        return value;
    }
}
