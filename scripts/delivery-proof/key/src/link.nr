use std::hash::sha256_compression as compress;
global INIT: [u32;8] = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];

fn block(msg: [u32;8], prefix: u32) -> [u32;16] {
    let mut b = [0;16];
    for i in 0..8 { b[i]=msg[i]; }
    b[8] = 0x80000000;
    b[15] = prefix + 256;
    b
}

fn pad(k: [u32;8], c: u32) -> [u32;8] {
    let mut b = [c;16];
    for i in 0..8 { b[i]=k[i]^c; }
    compress(b, INIT)
}

fn outer(k: [u32;8], inner: [u32;8]) -> [u32;8] {
    compress(block(inner,512), pad(k,0x5c5c5c5c))
}

// The verifier reconstructs the public, SHA-256 padded HKDF info || 0x01
// from the exact order context. The private salt and IKM are both 32 bytes.
pub fn derive_key(factor: [u32;8], secret: [u32;8], fh: [u32;8], sh: [u32;8], kh: [u32;8],
              info: [[u32;16];12], count: u8) -> [u32;8] {
    assert(compress(block(factor,0),INIT)==fh);
    assert(compress(block(secret,0),INIT)==sh);
    let prk = outer(secret, compress(block(factor,512),pad(secret,0x36363636)));
    let mut inner = pad(prk,0x36363636);
    assert(count>0 & count<=12);
    for i in 0..12 {
        let next = compress(info[i],inner);
        inner = if (i as u8) < count { next } else { inner };
    }
    let key = outer(prk,inner);
    assert(compress(block(key,0),INIT)==kh);
    key
}

pub fn hash16(plain: [u8;16]) -> [u32;8] {
    let mut b = [0;16];
    for i in 0..16 { b[i/4]=(b[i/4]<<8) | (plain[i] as u32); }
    b[4]=0x80000000;
    b[15]=128;
    compress(b,INIT)
}
