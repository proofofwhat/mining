#include <stdio.h>
#include <stdint.h>
#include <string.h>
#include <pthread.h>
#include <stdlib.h>
#ifdef __APPLE__
#define COMMON_DIGEST_FOR_OPENSSL
#include <CommonCrypto/CommonDigest.h>
#else
// Linux: cc -O3 -pthread mine-fixture.c -lcrypto
#define OPENSSL_SUPPRESS_DEPRECATED
#include <openssl/sha.h>
#define CC_SHA256(d, n, md) SHA256((d), (n), (md))
#endif

static uint8_t base[80];
static volatile int found = 0;
static uint8_t result[80];
static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;

static void hexdec(const char *h, uint8_t *out, int n) {
  for (int i = 0; i < n; i++) sscanf(h + 2*i, "%2hhx", out + i);
}

typedef struct { uint32_t start, stride; } arg_t;

static void *worker(void *p) {
  arg_t *a = (arg_t *)p;
  uint8_t hdr[80];
  memcpy(hdr, base, 80);
  // version rolling: low 16 bits of version are free per-thread
  hdr[0] = (uint8_t)(a->start & 0xff);
  hdr[1] = (uint8_t)((a->start >> 8) & 0xff);
  uint8_t h1[32], h2[32];
  // The first 64 bytes never change in this thread, so hash them once.
  SHA256_CTX mid, ctx;
  SHA256_Init(&mid);
  SHA256_Update(&mid, hdr, 64);
  for (uint64_t nonce = 0; nonce <= 0xffffffffULL && !found; nonce++) {
    hdr[76] = (uint8_t)(nonce & 0xff);
    hdr[77] = (uint8_t)((nonce >> 8) & 0xff);
    hdr[78] = (uint8_t)((nonce >> 16) & 0xff);
    hdr[79] = (uint8_t)((nonce >> 24) & 0xff);
    ctx = mid;
    SHA256_Update(&ctx, hdr + 64, 16);
    SHA256_Final(h1, &ctx);
    CC_SHA256(h1, 32, h2);
    if (h2[31] == 0 && h2[30] == 0 && h2[29] == 0 && h2[28] == 0) {
      if (h2[27] == 0xff && h2[26] == 0xff) continue;
      pthread_mutex_lock(&mu);
      if (!found) { memcpy(result, hdr, 80); found = 1; }
      pthread_mutex_unlock(&mu);
      return NULL;
    }
  }
  return NULL;
}

int main(int argc, char **argv) {
  hexdec(argv[1], base, 80);
  int n = argc > 2 ? atoi(argv[2]) : 10;
  pthread_t th[32]; arg_t ar[32];
  for (int i = 0; i < n; i++) { ar[i].start = i; ar[i].stride = n; pthread_create(&th[i], NULL, worker, &ar[i]); }
  for (int i = 0; i < n; i++) pthread_join(th[i], NULL);
  if (!found) { fprintf(stderr, "no solution\n"); return 1; }
  for (int i = 0; i < 80; i++) printf("%02x", result[i]);
  printf("\n");
  return 0;
}
