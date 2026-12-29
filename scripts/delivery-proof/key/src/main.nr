mod link;
fn main(factor: [u32;8], secret: [u32;8], fh: pub [u32;8], sh: pub [u32;8], kh: pub [u32;8],
        info: pub [[u32;16];12], count: pub u8) {
    let _key=link::derive_key(factor,secret,fh,sh,kh,info,count);
}
