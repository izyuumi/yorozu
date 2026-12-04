/*
 * SPDX-License-Identifier: Apache-2.0 OR ISC OR MIT
 *
 * Single compilation unit: the monolithic mlkem-native build for ML-KEM-768,
 * configured by yorozu_mlkem_config.h.
 */

#define __STDC_WANT_LIB_EXT1__ 1
#define MLK_CONFIG_FILE "yorozu_mlkem_config.h"

#include "mlkem/mlkem_native.c"
#include "CMLKEMNative.h"

void yorozu_mlkem768_wipe(void *ptr, size_t len)
{
  mlk_zeroize(ptr, len);
}
