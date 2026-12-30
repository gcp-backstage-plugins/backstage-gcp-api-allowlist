### Fixed

- A read that fails keeps the switchboard, the change history and the exception queue, said as read earlier. An answer
  that never comes, or is cut off, is said as an unknown outcome, and the page reads again. An ended session is said as
  such. The focus stays on Retry (#105). A call stopped because the session cannot be
  renewed is told as such, and an unreadable answer is no longer titled "cannot be reached".
