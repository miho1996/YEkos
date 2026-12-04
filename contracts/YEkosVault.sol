// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {WOTS} from "./WOTS.sol";

interface IERC20Minimal {
    function transfer(address to, uint256 amount) external returns (bool);
}

/// @title YEkosVault
/// @notice A vault controlled by hash-based (post-quantum) one-time signatures.
///
/// Model:
/// - The owner holds a secret from which 256 Winternitz one-time keys are derived.
///   The vault stores only the Merkle root of their public keys and a public seed.
/// - Every action is signed with a fresh one-time key and queued behind a time delay.
///   After the delay anyone can execute it.
/// - During the delay the action can be cancelled by the owner (with another one-time
///   signature) or by an optional guardian address. The guardian can only cancel;
///   it can never move funds or change settings.
/// - Leaf 255 is reserved for key rotation, so the vault can never run out of keys.
/// - Recovery: if the owner loses the key file, the guardian can start a move to a new
///   key set chosen by the owner. It waits RECOVERY_DELAY (30 days), during which the
///   owner can cancel it with a one-time signature. A thief holding the old key file
///   could cancel it too, which is why the time-lock and guardian veto come first.
/// - The guardian cannot veto a change of guardian, so a lost or hostile guardian can
///   always be replaced by the owner after the normal delay.
///
/// Security notes:
/// - A one-time key MUST NEVER sign two different messages. Clients must mark a leaf
///   as spent before broadcasting, even if the transaction later fails.
/// - Messages are bound to chain id, vault address, key epoch and action nonce,
///   so a signature cannot be replayed on another chain, vault, epoch or action.
contract YEkosVault {
    // ---------------------------------------------------------------- constants

    bytes32 public constant DOMAIN = keccak256("YEKOS_VAULT_V1");

    uint8 public constant KIND_TRANSFER = 1; // abi.encode(address token, address to, uint256 amount)
    uint8 public constant KIND_ROTATE = 2; // abi.encode(bytes32 newRoot, bytes32 newSeed)
    uint8 public constant KIND_GUARDIAN = 3; // abi.encode(address newGuardian)
    uint8 public constant KIND_DELAY = 4; // abi.encode(uint64 newDelay)
    uint8 public constant KIND_CANCEL = 5; // abi.encode(uint256 id) — executed immediately
    uint8 public constant KIND_RECOVER = 6; // abi.encode(bytes32 newRoot, bytes32 newSeed) — started by the guardian

    uint256 public constant ROTATION_LEAF = 255;
    uint64 public constant MIN_DELAY = 1 hours;
    uint64 public constant MAX_DELAY = 30 days;
    uint64 public constant RECOVERY_DELAY = 30 days;

    // ---------------------------------------------------------------- state

    struct Pending {
        uint8 kind;
        bool done;
        uint64 unlockAt;
        bytes data;
    }

    bytes32 public root;
    bytes32 public seed;
    uint32 public epoch;
    uint256 public usedLeaves; // bitmap of spent one-time keys in the current epoch
    address public guardian;
    uint64 public delay;
    uint256 public nonce; // next action id; also part of every signed message

    mapping(uint256 => Pending) internal _pending;

    // ---------------------------------------------------------------- events

    event Received(address indexed from, uint256 amount);
    event Queued(uint256 indexed id, uint8 kind, uint256 leaf, uint64 unlockAt, bytes data);
    event Executed(uint256 indexed id, uint8 kind);
    event Cancelled(uint256 indexed id, address by);
    event Rotated(uint32 epoch, bytes32 root, bytes32 seed);
    event GuardianChanged(address guardian);
    event DelayChanged(uint64 delay);
    event RecoveryStarted(uint256 indexed id, bytes32 newRoot, uint64 unlockAt);

    // ---------------------------------------------------------------- errors

    error BadKind();
    error BadLeaf();
    error LeafUsed();
    error BadSignature();
    error BadData();
    error NotFound();
    error AlreadyDone();
    error TooEarly();
    error NotGuardian();
    error TransferFailed();
    error GuardianCannotVeto();

    // ---------------------------------------------------------------- setup

    constructor(bytes32 root_, bytes32 seed_, address guardian_, uint64 delay_) {
        if (root_ == bytes32(0)) revert BadData();
        if (delay_ < MIN_DELAY || delay_ > MAX_DELAY) revert BadData();
        root = root_;
        seed = seed_;
        guardian = guardian_;
        delay = delay_;
        emit Rotated(0, root_, seed_);
        emit GuardianChanged(guardian_);
        emit DelayChanged(delay_);
    }

    receive() external payable {
        emit Received(msg.sender, msg.value);
    }

    // ---------------------------------------------------------------- views

    /// @notice The digest the owner must sign for action (`kind`, `data`) at action id `id`.
    function messageHash(uint8 kind, bytes memory data, uint256 id) public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN, block.chainid, address(this), epoch, id, kind, keccak256(data)));
    }

    function pending(uint256 id) external view returns (Pending memory) {
        return _pending[id];
    }

    function isLeafUsed(uint256 leaf) public view returns (bool) {
        return leaf < WOTS.LEAVES && (usedLeaves >> leaf) & 1 == 1;
    }

    // ---------------------------------------------------------------- owner actions

    /// @notice Queues an action signed with one-time key `leaf`. Executable after `delay`.
    function queue(
        uint8 kind,
        bytes calldata data,
        uint256 leaf,
        bytes32[67] calldata sig,
        bytes32[8] calldata path
    ) external returns (uint256 id) {
        if (kind < KIND_TRANSFER || kind > KIND_DELAY) revert BadKind();
        // The last key is kept for rotation so the vault can never lock itself out.
        if (leaf == ROTATION_LEAF && kind != KIND_ROTATE) revert BadLeaf();
        _validate(kind, data);

        id = nonce;
        _consume(leaf, messageHash(kind, data, id), sig, path);
        nonce = id + 1;

        uint64 unlockAt = uint64(block.timestamp) + delay;
        _pending[id] = Pending({kind: kind, done: false, unlockAt: unlockAt, data: data});
        emit Queued(id, kind, leaf, unlockAt, data);
    }

    /// @notice Cancels a pending action immediately, signed with one-time key `leaf`.
    function cancelSigned(uint256 id, uint256 leaf, bytes32[67] calldata sig, bytes32[8] calldata path)
        external
    {
        if (leaf == ROTATION_LEAF) revert BadLeaf();
        uint256 n = nonce;
        _consume(leaf, messageHash(KIND_CANCEL, abi.encode(id), n), sig, path);
        nonce = n + 1;
        _cancel(id);
    }

    /// @notice The guardian can cancel pending actions, except a change of guardian, and can
    ///         start a recovery. It can never move funds or change other settings.
    function cancel(uint256 id) external {
        _onlyGuardian();
        if (_pending[id].kind == KIND_GUARDIAN) revert GuardianCannotVeto();
        _cancel(id);
    }

    /// @notice Starts moving the vault to a new key set (the owner's new root and seed) when the
    ///         owner has lost the key file. Executable after RECOVERY_DELAY unless cancelled.
    function startRecovery(bytes32 newRoot, bytes32 newSeed) external returns (uint256 id) {
        _onlyGuardian();
        if (newRoot == bytes32(0)) revert BadData();
        id = nonce;
        nonce = id + 1;
        uint64 unlockAt = uint64(block.timestamp) + RECOVERY_DELAY;
        bytes memory data = abi.encode(newRoot, newSeed);
        _pending[id] = Pending({kind: KIND_RECOVER, done: false, unlockAt: unlockAt, data: data});
        emit Queued(id, KIND_RECOVER, type(uint256).max, unlockAt, data);
        emit RecoveryStarted(id, newRoot, unlockAt);
    }

    /// @notice Executes a pending action after its delay. Callable by anyone.
    function execute(uint256 id) external {
        Pending storage p = _pending[id];
        if (p.unlockAt == 0) revert NotFound();
        if (p.done) revert AlreadyDone();
        if (block.timestamp < p.unlockAt) revert TooEarly();
        p.done = true;

        uint8 kind = p.kind;
        bytes memory data = p.data;
        if (kind == KIND_TRANSFER) {
            (address token, address to, uint256 amount) = abi.decode(data, (address, address, uint256));
            _send(token, to, amount);
        } else if (kind == KIND_ROTATE || kind == KIND_RECOVER) {
            (bytes32 newRoot, bytes32 newSeed) = abi.decode(data, (bytes32, bytes32));
            root = newRoot;
            seed = newSeed;
            usedLeaves = 0;
            epoch += 1;
            emit Rotated(epoch, newRoot, newSeed);
        } else if (kind == KIND_GUARDIAN) {
            guardian = abi.decode(data, (address));
            emit GuardianChanged(guardian);
        } else {
            delay = abi.decode(data, (uint64));
            emit DelayChanged(delay);
        }
        emit Executed(id, kind);
    }

    // ---------------------------------------------------------------- internal

    function _onlyGuardian() internal view {
        if (msg.sender != guardian || guardian == address(0)) revert NotGuardian();
    }

    function _consume(uint256 leaf, bytes32 m, bytes32[67] calldata sig, bytes32[8] calldata path) internal {
        if (leaf >= WOTS.LEAVES) revert BadLeaf();
        if ((usedLeaves >> leaf) & 1 == 1) revert LeafUsed();
        if (!WOTS.verify(root, seed, leaf, m, sig, path)) revert BadSignature();
        usedLeaves |= (uint256(1) << leaf);
    }

    function _cancel(uint256 id) internal {
        Pending storage p = _pending[id];
        if (p.unlockAt == 0) revert NotFound();
        if (p.done) revert AlreadyDone();
        p.done = true;
        emit Cancelled(id, msg.sender);
    }

    function _validate(uint8 kind, bytes calldata data) internal pure {
        if (kind == KIND_TRANSFER) {
            if (data.length != 96) revert BadData();
            (, address to,) = abi.decode(data, (address, address, uint256));
            if (to == address(0)) revert BadData();
        } else if (kind == KIND_ROTATE) {
            if (data.length != 64) revert BadData();
            (bytes32 newRoot,) = abi.decode(data, (bytes32, bytes32));
            if (newRoot == bytes32(0)) revert BadData();
        } else if (kind == KIND_GUARDIAN) {
            if (data.length != 32) revert BadData();
            abi.decode(data, (address));
        } else {
            if (data.length != 32) revert BadData();
            uint64 d = abi.decode(data, (uint64));
            if (d < MIN_DELAY || d > MAX_DELAY) revert BadData();
        }
    }

    function _send(address token, address to, uint256 amount) internal {
        if (token == address(0)) {
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else {
            (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20Minimal.transfer, (to, amount)));
            if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
            if (ret.length == 0 && token.code.length == 0) revert TransferFailed();
        }
    }
}
