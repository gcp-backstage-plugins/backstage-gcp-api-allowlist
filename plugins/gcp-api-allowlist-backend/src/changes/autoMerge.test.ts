import { addsOnly, autoMergeStatus } from './autoMerge';

const base = 'activate_apis = [\n  "compute.googleapis.com",\n]\n';
const A = 'a.googleapis.com';

describe('addsOnly', () => {
  it.each([
    [
      'tfvars',
      base,
      'activate_apis = [\n  "a.googleapis.com",\n  "compute.googleapis.com",\n]\n',
    ],
    [
      'json, the former last line gaining a comma',
      '{\n  "apis": [\n    "0.googleapis.com"\n  ]\n}\n',
      '{\n  "apis": [\n    "0.googleapis.com",\n    "a.googleapis.com"\n  ]\n}\n',
    ],
    [
      'yaml',
      'apis:\n  - b.googleapis.com\n',
      'apis:\n  - a.googleapis.com\n  - b.googleapis.com\n',
    ],
  ])('accepts one added line per API (%s)', (_name, before, after) => {
    expect(addsOnly(before, after, [A])).toBe(true);
  });

  it.each([
    ['nothing is added', base, base],
    [
      'another service is added',
      base,
      `${base.slice(0, -2)}  "b.googleapis.com",\n]\n`,
    ],
    [
      'a line is removed',
      base,
      'activate_apis = [\n  "a.googleapis.com",\n]\n',
    ],
    [
      'the list is written again',
      'x = ["b.googleapis.com"]\n',
      'x = [\n  "a.googleapis.com",\n  "b.googleapis.com",\n]\n',
    ],
    [
      'a block is appended',
      'y = 1\n',
      'y = 1\n\nx = [\n  "a.googleapis.com",\n]\n',
    ],
    [
      'the line carries more than the name',
      base,
      `${base.slice(0, -2)}  "a.googleapis.com", "b.googleapis.com",\n]\n`,
    ],
    [
      'the line is added twice',
      base,
      `${base.slice(0, -2)}  "a.googleapis.com",\n  "a.googleapis.com",\n]\n`,
    ],
    [
      'the end of the file is gone',
      base,
      'activate_apis = [\n  "compute.googleapis.com",\n  "a.googleapis.com",',
    ],
    [
      'the line endings change',
      base,
      'activate_apis = [\r\n  "a.googleapis.com",\r\n  "compute.googleapis.com",\r\n]\r\n',
    ],
  ])('refuses when %s', (_name, before, after) => {
    expect(addsOnly(before, after, [A])).toBe(false);
  });
});

describe('autoMergeStatus', () => {
  it('keeps what gcp-core says and calls anything else not confirmed', () => {
    expect(autoMergeStatus('enabled')).toBe('enabled');
    expect(autoMergeStatus('not_requested')).toBe('not_confirmed');
    expect(autoMergeStatus('soon')).toBe('not_confirmed');
    expect(autoMergeStatus(undefined)).toBe('not_confirmed');
  });
});
