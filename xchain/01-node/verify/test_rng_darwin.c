// For the functional test library on macOS only. Never linked into the node.
#define _DARWIN_C_SOURCE
#include <stdint.h>
#include <stdlib.h>
int randombytes(uint8_t *dst, size_t bytes) {
    arc4random_buf(dst, bytes);
    return 0;
}
