### Changed

- **Nothing is sent while the states of the APIs are simulated**, even with shadow mode off: with
  `gcpCore.clients.mode` unset or `simulated`, a change or an approval is now a dry run. The page, the response
  (`dryRunReason`), the audit log and the start log say why (#21).
- A holder of `gcp.apiallowlist.admin.manage` may now approve or reject their own exception request; the audit log
  records `ownRequest`, and an approval by its requester is said in the queue and the history. The `403`
  `own-request` is no longer answered (#21).

### To do when you upgrade

- **If your merge requests are sent today while `gcpCore.clients.mode` is unset or `simulated`, they stop.** Set
  `gcpCore.clients.mode: google` to read the real states and send again (#21).
- If two people must be involved in an exception, check that nobody both asks for restricted APIs and holds
  `gcp.apiallowlist.admin.manage` (#21).
