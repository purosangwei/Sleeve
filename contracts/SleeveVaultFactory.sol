// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {QuantumVault} from "./QuantumVault.sol";

/// @title SleeveVaultFactory: makes a creator's quantum-safe vault for the stock launchpad.
/// @notice Kept separate so the stock launchpad fits under Ethereum's contract size limit. Anyone can use it; a vault
///         only answers to the hash key it was made with.
contract SleeveVaultFactory {
    event VaultMade(address vault, bytes32 pubSeed, bytes32 root);

    function make(bytes32 pubSeed, bytes32 root) external returns (address vault) {
        vault = address(new QuantumVault(pubSeed, root));
        emit VaultMade(vault, pubSeed, root);
    }
}
