// What Supafaust's threading file (mednafen/mthreading/MThreading_POSIX.cpp) links against and single-threaded
// emscripten doesn't have. Nothing calls these with the shim's options (renderer "st", both affinities "0x0"), so they
// only have to exist; each fails the way the real call would on a system without it.
#include <errno.h>
#include <semaphore.h>
#include <stddef.h>
#include <time.h>

int pthread_getaffinity_np(unsigned long thread, size_t size, void *set) {
  (void)thread; (void)size; (void)set;
  return ENOSYS;
}

int pthread_setaffinity_np(unsigned long thread, size_t size, const void *set) {
  (void)thread; (void)size; (void)set;
  return ENOSYS;
}

// no other thread can post the semaphore, so waiting longer can't help: take it now or time out
int sem_timedwait(sem_t *sem, const struct timespec *timeout) {
  (void)timeout;
  if (sem_trywait(sem) == 0) {
    return 0;
  }
  errno = ETIMEDOUT;
  return -1;
}
