"""The pipeline job of templates/ci that refuses a request removing an API (HOW_TO_INTEGRATE.md, Auto-merge).

Each test builds a repository, then runs the very command lines of the GitLab job and of the GitHub job in it, with the
variables the forge would give them.
"""

import os
import pathlib
import re
import shutil
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
CI = ROOT / "templates" / "ci"
SCRIPT = CI / "refuse-api-removal.sh"
GITLAB = CI / "gitlab" / "refuse-api-removal.gitlab-ci.yml"
GITHUB = CI / "github" / "refuse-api-removal.yml"
FILE = "projects/dev/demo/apis.auto.tfvars"

# The default of `gitops.branchPrefix`.
PREFIX = re.search(
    r"branchPrefix: z.*?\.default\('([^']+)'\)",
    (ROOT / "plugins/gcp-api-allowlist-backend/src/config.ts").read_text(encoding="utf-8"),
    re.S,
).group(1)
BASE = 'activate_apis = [\n  "compute.googleapis.com",\n  "logging.googleapis.com"\n]\n'


def commands(template, key):
    """The shell lines under `script:` (GitLab) or `run: |` (GitHub)."""
    lines = template.read_text(encoding="utf-8").splitlines()
    start = next(i for i, line in enumerate(lines) if re.match(rf"\s*{key}:", line))
    indent = len(lines[start]) - len(lines[start].lstrip())
    block = []
    for line in lines[start + 1 :]:
        if line.strip() and len(line) - len(line.lstrip()) <= indent:
            break
        if line.strip():
            block.append(re.sub(r"^- ", "", line.strip()))
    return "\n".join(block)


class Job(unittest.TestCase):
    def setUp(self):
        self.repo = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.repo)
        self.git("init", "-q", "-b", "main")
        (self.repo / "ci").mkdir()
        shutil.copy(SCRIPT, self.repo / "ci" / SCRIPT.name)
        self.write(FILE, BASE)
        self.commit("base")

    def git(self, *args):
        env = dict(os.environ, GIT_CONFIG_GLOBAL="/dev/null", GIT_CONFIG_NOSYSTEM="1")
        identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"]
        return subprocess.run(
            ["git", *identity, *args], cwd=self.repo, env=env, check=True, capture_output=True, text=True
        ).stdout.strip()

    def write(self, name, content):
        path = self.repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content.encode())

    def commit(self, message):
        self.git("add", "-A")
        self.git("commit", "-q", "-m", message)
        return self.git("rev-parse", "HEAD")

    def request(self, content, name=FILE):
        """A request branch from main that gives the file this content (None: deletes it)."""
        self.git("checkout", "-q", "-b", f"{PREFIX}/demo/0123456789ab", "main")
        if content is None:
            (self.repo / name).unlink()
        else:
            self.write(name, content)
        head = self.commit("request")
        return self.git("rev-parse", "main"), head

    def run_jobs(self, base, head, labels=""):
        """The exit code of each forge's job."""
        results = {}
        for forge, template, key, variables in (
            (
                "gitlab",
                GITLAB,
                "script",
                {
                    "CI_MERGE_REQUEST_DIFF_BASE_SHA": base,
                    "CI_COMMIT_SHA": head,
                    "CI_MERGE_REQUEST_LABELS": labels,
                },
            ),
            ("github", GITHUB, "run", {"BASE_SHA": base, "HEAD_SHA": head, "REQUEST_LABELS": labels}),
        ):
            done = subprocess.run(
                ["bash", "-euo", "pipefail", "-c", commands(template, key)],
                cwd=self.repo,
                env={"PATH": os.environ["PATH"], **variables},
                capture_output=True,
                text=True,
            )
            results[forge] = (done.returncode, done.stdout + done.stderr)
        return results

    def assert_accepted(self, results):
        for forge, (code, output) in results.items():
            self.assertEqual(code, 0, f"{forge}: {output}")

    def assert_refused(self, results, naming):
        for forge, (code, output) in results.items():
            self.assertEqual(code, 1, f"{forge}: {output}")
            self.assertIn(naming, output, forge)

    def test_accepts_added_apis_with_the_comma_added_to_the_former_last_item(self):
        self.assert_accepted(
            self.run_jobs(
                *self.request(
                    'activate_apis = [\n  "compute.googleapis.com",\n  "logging.googleapis.com",\n'
                    '  "storage.googleapis.com"\n]\n'
                )
            )
        )

    def test_accepts_the_comma_before_a_comment(self):
        self.write(FILE, 'x = [\n  "a.googleapis.com" # kept\n]\n')
        self.commit("commented")
        self.assert_accepted(
            self.run_jobs(*self.request('x = [\n  "a.googleapis.com", # kept\n  "b.googleapis.com"\n]\n'))
        )

    def test_accepts_a_yaml_item_added(self):
        self.write("apis.yaml", "apis:\n  - b.googleapis.com\n")
        self.commit("yaml")
        self.assert_accepted(
            self.run_jobs(*self.request("apis:\n  - a.googleapis.com\n  - b.googleapis.com\n", "apis.yaml"))
        )

    def test_refuses_a_removed_api(self):
        results = self.run_jobs(*self.request('activate_apis = [\n  "compute.googleapis.com",\n]\n'))
        self.assert_refused(results, "logging.googleapis.com")

    def test_refuses_a_request_written_from_a_file_older_than_its_branch(self):
        # What the job is there for: an API merged after the file was read and before the request branch was made.
        self.write(FILE, BASE.replace('"logging.googleapis.com"', '"logging.googleapis.com",\n  "storage.googleapis.com"'))
        self.commit("merged in between")
        stale = BASE.replace('  "compute', '  "bigquery.googleapis.com",\n  "compute')
        self.assert_refused(self.run_jobs(*self.request(stale)), "storage.googleapis.com")

    def test_looks_at_the_request_only_not_at_what_the_target_gained_since(self):
        base, head = self.request(BASE.replace('  "compute', '  "bigquery.googleapis.com",\n  "compute'))
        self.git("checkout", "-q", "main")
        self.write(FILE, BASE.replace('"logging.googleapis.com"', '"logging.googleapis.com",\n  "storage.googleapis.com"'))
        later = self.commit("merged later")
        self.assert_accepted(self.run_jobs(later, head))

    def test_refuses_an_api_turned_into_a_comment(self):
        results = self.run_jobs(*self.request(BASE.replace('  "logging', '  # "logging')))
        self.assert_refused(results, "logging.googleapis.com")

    def test_refuses_one_of_two_equal_lines_removed(self):
        self.write(FILE, 'a = [\n  "x.googleapis.com",\n]\nb = [\n  "x.googleapis.com",\n]\n')
        self.commit("twice")
        results = self.run_jobs(*self.request('a = [\n  "x.googleapis.com",\n]\nb = [\n]\n'))
        self.assert_refused(results, "x.googleapis.com")

    def test_refuses_a_deleted_file(self):
        self.assert_refused(self.run_jobs(*self.request(None)), "compute.googleapis.com")

    def test_lets_a_removal_through_once_a_person_labelled_the_request(self):
        base, head = self.request('activate_apis = [\n  "compute.googleapis.com",\n]\n')
        self.assert_accepted(self.run_jobs(base, head, labels="infra,api-removal-approved"))
        self.assert_refused(self.run_jobs(base, head, labels="not-api-removal-approved"), "logging")

    def test_fails_when_the_commits_cannot_be_compared(self):
        for forge, (code, output) in self.run_jobs("0" * 40, "1" * 40).items():
            self.assertNotEqual(code, 0, f"{forge}: {output}")

    def test_runs_on_the_branches_of_the_default_prefix_with_the_history(self):
        gitlab = GITLAB.read_text(encoding="utf-8")
        github = GITHUB.read_text(encoding="utf-8")
        self.assertIn("$CI_MERGE_REQUEST_SOURCE_BRANCH_NAME =~ /^%s\\//" % PREFIX.replace("/", "\\/"), gitlab)
        self.assertIn('GIT_DEPTH: "0"', gitlab)
        self.assertIn(f"startsWith(github.head_ref, '{PREFIX}/')", github)
        self.assertIn("fetch-depth: 0", github)
        self.assertIn("labeled, unlabeled", github)


if __name__ == "__main__":
    unittest.main()
