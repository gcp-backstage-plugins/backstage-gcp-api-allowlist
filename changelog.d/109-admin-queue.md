### Fixed

- The administration queue only reads the live state of projects that have something left to judge, a few at a time,
  within 5 seconds, skips a project that refuses and stops at a general failure, and marks what it could not check (`unchecked` in the response). An old exception is judged
  however many requests its project made since (#109).
