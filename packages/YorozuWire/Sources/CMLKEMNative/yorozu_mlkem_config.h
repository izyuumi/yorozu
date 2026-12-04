/*
 * SPDX-License-Identifier: Apache-2.0 OR ISC OR MIT
 *
 * Yorozu build configuration for the vendored mlkem-native: ML-KEM-768 only,
 * portable C (no native backends, no inline assembly), randomness from
 * SecRandomCopyBytes and zeroization through memset_s.
 */

#ifndef YOROZU_MLKEM_CONFIG_H
#define YOROZU_MLKEM_CONFIG_H

#define MLK_CONFIG_PARAMETER_SET 768
#define MLK_CONFIG_NAMESPACE_PREFIX yorozu_mlkem768
#define MLK_CONFIG_NO_ASM
#define MLK_CONFIG_CUSTOM_ZEROIZE
#define MLK_CONFIG_CUSTOM_RANDOMBYTES

#if !defined(__ASSEMBLER__)
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include <Security/SecRandom.h>

static inline void mlk_zeroize(void *ptr, size_t len)
{
  if (len != 0)
  {
    memset_s(ptr, len, 0, len);
  }
}

static inline int mlk_randombytes(uint8_t *ptr, size_t len)
{
  return SecRandomCopyBytes(kSecRandomDefault, len, ptr) == errSecSuccess ? 0 : -1;
}
#endif

#endif
