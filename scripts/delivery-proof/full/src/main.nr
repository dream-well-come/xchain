mod link;
mod gcm;
fn main(factor: [u32;8], secret: [u32;8], fh: pub [u32;8], sh: pub [u32;8], kh: pub [u32;8],
        info: pub [[u32;16];12], count: pub u8, plain: [u8;16], fp: pub [u32;8], iv: pub [u8;12], packet: pub [u8;32]) {
    let key=link::derive_key(factor,secret,fh,sh,kh,info,count);
    assert(link::hash16(plain)==fp);
    let mut bytes=[0;32];
    let mut aad=[0;71];
    for i in 0..7 { aad[i]= "sha256:".as_bytes()[i]; }
    for i in 0..32 { bytes[i]= (key[i/4] >> (((3-i%4)*8) as u8)) as u8; }
    for i in 0..64 {
        let n = ((fp[i/8] >> (((7-i%8)*4) as u8)) as u8) & 15;
        aad[i+7] = if n < 10 { n+48 } else { n+87 };
    }
    gcm::check_gcm(bytes,iv,aad,plain,packet);
}
