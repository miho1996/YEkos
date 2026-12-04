// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title WOTS
/// @notice Verifier for Winternitz one-time signatures (w = 16) over keccak256,
///         with 256 one-time keys held in a Merkle tree of height 8.
/// @dev Parameters:
///      - message digest: 256 bits -> 64 base-16 digits
///      - checksum: sum(15 - d_i) <= 960 -> 3 base-16 digits
///      - 67 hash chains of length 15 per one-time key
///      Every chain step is domain-separated with (seed, leaf, chain index, step),
///      so outputs of different keys, chains and positions never collide by design.
///
///      Hash definitions (must match lib/wots.js):
///        step(seed, leaf, i, s, x) = keccak256(seed || uint32 leaf || uint8 i || uint8 s || x)
///        leafHash = keccak256(0x00 || seed || uint32 leaf || end_0 || ... || end_66)
///        node     = keccak256(0x01 || left || right)
library WOTS {
    uint256 internal constant W_MAX = 15; // w - 1
    uint256 internal constant LEN = 67; // 64 message digits + 3 checksum digits
    uint256 internal constant HEIGHT = 8; // 2^8 = 256 one-time keys
    uint256 internal constant LEAVES = 256;

    /// @notice Returns the 67 base-16 digits (message + checksum) for `m`.
    function digits(bytes32 m) internal pure returns (uint8[LEN] memory d) {
        uint256 v = uint256(m);
        uint256 csum;
        for (uint256 i; i < 64; ++i) {
            uint256 di = (v >> (252 - 4 * i)) & 0xF;
            d[i] = uint8(di);
            csum += W_MAX - di;
        }
        d[64] = uint8((csum >> 8) & 0xF);
        d[65] = uint8((csum >> 4) & 0xF);
        d[66] = uint8(csum & 0xF);
    }

    /// @notice Advances `x` along chain `i` of key `leaf` from position `start` to position 15.
    function chainToEnd(bytes32 seed, uint256 leaf, uint256 i, uint256 start, bytes32 x)
        internal
        pure
        returns (bytes32 out)
    {
        assembly {
            let p := mload(0x40) // scratch: not allocated, nothing else uses it in this call
            mstore(p, seed)
            let tag := or(shl(16, and(leaf, 0xffffffff)), shl(8, and(i, 0xff)))
            out := x
            for { let s := start } lt(s, W_MAX) { s := add(s, 1) } {
                // bytes [32..38): uint32 leaf | uint8 i | uint8 s
                mstore(add(p, 32), shl(208, or(tag, s)))
                // bytes [38..70): x
                mstore(add(p, 38), out)
                out := keccak256(p, 70)
            }
        }
    }

    /// @notice Recomputes the Merkle leaf for one-time key `leaf` from a signature over `m`.
    function leafFromSig(bytes32 seed, uint256 leaf, bytes32 m, bytes32[LEN] calldata sig)
        internal
        pure
        returns (bytes32)
    {
        uint8[LEN] memory d = digits(m);
        bytes32[LEN] memory ends;
        for (uint256 i; i < LEN; ++i) {
            ends[i] = chainToEnd(seed, leaf, i, d[i], sig[i]);
        }
        return keccak256(abi.encodePacked(bytes1(0x00), seed, uint32(leaf), ends));
    }

    /// @notice Folds `node` up the tree along `path` for position `leaf`.
    function rootFromPath(bytes32 node, uint256 leaf, bytes32[HEIGHT] calldata path)
        internal
        pure
        returns (bytes32)
    {
        uint256 idx = leaf;
        for (uint256 h; h < HEIGHT; ++h) {
            if (idx & 1 == 0) {
                node = keccak256(abi.encodePacked(bytes1(0x01), node, path[h]));
            } else {
                node = keccak256(abi.encodePacked(bytes1(0x01), path[h], node));
            }
            idx >>= 1;
        }
        return node;
    }

    /// @notice True if `sig` is a valid signature of `m` by one-time key `leaf` under `root`.
    function verify(
        bytes32 root,
        bytes32 seed,
        uint256 leaf,
        bytes32 m,
        bytes32[LEN] calldata sig,
        bytes32[HEIGHT] calldata path
    ) internal pure returns (bool) {
        if (leaf >= LEAVES) return false;
        return rootFromPath(leafFromSig(seed, leaf, m, sig), leaf, path) == root;
    }
}
