/*
 * SPDX-License-Identifier: Apache-2.0 OR ISC OR MIT
 *
 * The ML-KEM-768 functions of the vendored mlkem-native build
 * (namespace yorozu_mlkem768, see yorozu_mlkem_config.h). Sizes:
 * public key 1184, secret key 2400, ciphertext 1088, shared secret 32,
 * key generation coins 64 (d || z), encapsulation coins 32 (m).
 * Every function returns 0 on success.
 */

#ifndef CMLKEMNATIVE_H
#define CMLKEMNATIVE_H

#include <stddef.h>
#include <stdint.h>

int yorozu_mlkem768_keypair_derand(uint8_t *pk, uint8_t *sk, const uint8_t *coins);
int yorozu_mlkem768_keypair(uint8_t *pk, uint8_t *sk);
int yorozu_mlkem768_enc_derand(uint8_t *ct, uint8_t *ss, const uint8_t *pk, const uint8_t *coins);
int yorozu_mlkem768_enc(uint8_t *ct, uint8_t *ss, const uint8_t *pk);
int yorozu_mlkem768_dec(uint8_t *ss, const uint8_t *ct, const uint8_t *sk);
void yorozu_mlkem768_wipe(void *ptr, size_t len);

#endif
