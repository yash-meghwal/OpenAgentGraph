#include "core.h"
#include <string.h>

int fixture_check_capability(const char *action, const char *target) {
  if (action == NULL || target == NULL) {
    return 0;
  }
  if (strcmp(action, "read") == 0) {
    return 1;
  }
  return 0;
}
