// Independent decoder for the small unsigned examples in vectors/interop.json.
// Uses only Node built-ins. It does not validate scripts or broadcast anything.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const v = require('../vectors/interop.json');
const hex = b => b.toString('hex');
const bytes = s => Buffer.from(s, 'hex');
const sha = b => crypto.createHash('sha256').update(b).digest();
const twice = b => sha(sha(b));
const displayed = b => hex(Buffer.from(b).reverse());

function decode({raw, txid}) {
    const buf = bytes(raw);
    assert.equal(hex(buf), raw);
    assert.equal(displayed(twice(buf)), txid);
    let p = 0;
    function read(n) {
        const b = buf.subarray(p, p + n);
        p += n;
        assert.equal(b.length, n);
        return b;
    }
    function u32() { return read(4).readUInt32LE(); }
    function size() {
        const n = read(1)[0];
        assert.ok(n < 253, 'all compact counts in these fixtures fit one byte');
        return n;
    }
    const version = u32();
    assert.ok([2, 0x58430001].includes(version));
    const inputs = Array.from({length: size()}, () => {
        const id = displayed(read(32)), output = u32();
        assert.equal(size(), 0);
        return {id, output, sequence: u32()};
    });
    const outputs = Array.from({length: size()}, () => ({
        amount: read(8).readBigUInt64LE(), script: read(size())
    }));
    const locktime = u32(), expiry = version === 2 ? 0 : u32();
    assert.equal(p, buf.length);
    return {inputs, outputs, locktime, expiry};
}

function payload(record, kind, length) {
    assert.equal(hex(record.subarray(0, 7)), '5843414901' + kind + '00');
    assert.equal(record.length, length + 7);
    return record.subarray(7);
}
function note(tx, kind, length) {
    const {amount, script} = tx.outputs[tx.outputs.length - 1];
    assert.equal(amount, 0n);
    assert.equal(script[0], 0x6a);
    assert.equal(script[1], length + 7);
    return payload(script.subarray(2), kind, length);
}
function lock(digest) {
    return 'aa20' + hex(digest) + '87';
}

const reg = decode(v.registration), rot = decode(v.rotation);
const identity = note(reg, '01', 65), change = note(rot, '0c', 65);
assert.equal(identity[0], 1);
assert.equal(hex(reg.outputs[0].script), lock(identity.subarray(33)));
assert.equal(reg.outputs[0].amount, 100000n);
assert.equal(rot.inputs[0].id, v.registration.txid);
assert.equal(hex(change.subarray(0, 32)), v.registration.txid);
assert.equal(change[32], 4);
assert.equal(hex(rot.outputs[0].script), lock(change.subarray(33)));
assert.equal(rot.outputs[0].amount, 100000n);
const data = payload(bytes(v.data.record), '20', 67);
assert.equal(data[0], 1);
assert.equal(hex(sha(bytes(v.data.content))), v.data.digest);
assert.equal(hex(data.subarray(1, 33)), v.data.digest);
assert.equal(displayed(data.subarray(33, 65)), v.data.parent_txid);
assert.equal(data.readUInt16LE(65), v.data.parent_index);
assert.equal(reg.inputs[0].output, v.data.parent_index);
assert.equal(reg.inputs[0].id, v.data.parent_txid);

const locked = decode(v.lock), claim = decode(v.claim), refund = decode(v.refund);
const condition = note(locked, '21', 36), paid = note(claim, '22', 66);
const template = twice(bytes(v.payment_script));
// The refund authority is selected at lock time, independently of its destination.
assert.notEqual(v.claim_authority, v.refund_authority);
assert.ok(bytes(v.payment_script).includes(bytes(v.claim_authority)));
assert.ok(bytes(v.payment_script).includes(bytes(v.refund_authority)));
assert.ok(bytes(v.payment_script).includes(bytes(v.refund_lock)));
assert.equal(condition.readUInt32LE(), 301);
assert.equal(locked.locktime, 300);
assert.equal(locked.expiry, 301);
assert.equal(locked.outputs[0].amount, 1050000n);
assert.equal(hex(locked.outputs[0].script), lock(template));
assert.deepEqual(condition.subarray(4), template);
assert.deepEqual(paid.subarray(34), template);
assert.equal(displayed(paid.subarray(0, 32)), v.lock.txid);
assert.equal(paid.readUInt16LE(32), 0);
for (const tx of [claim, refund]) {
    assert.equal(tx.inputs[0].id, v.lock.txid);
    assert.equal(tx.inputs[0].output, 0);
    assert.equal(locked.outputs[0].amount - tx.outputs.reduce((n, o) => n + o.amount, 0n), 50000n);
}
assert.equal(claim.inputs[0].sequence, 6);
assert.deepEqual(claim.outputs.map(o => o.amount), [900000n, 100000n, 0n]);
assert.equal(claim.expiry, 337);
assert.equal(refund.locktime, 337);
assert.equal(refund.expiry, 0);
assert.equal(refund.outputs.length, 1);
assert.equal(hex(refund.outputs[0].script), v.refund_lock);
console.log('Node.js: registration, rotation, data, lock, claim and refund decoded');
