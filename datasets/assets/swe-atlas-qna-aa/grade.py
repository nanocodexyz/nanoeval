import datetime
import json
import re
import subprocess
import sys
from pathlib import Path

logs = Path("/logs/verifier")
logs.mkdir(parents=True, exist_ok=True)
case = json.loads(Path("/tests/case.json").read_text())
final = Path("/tests/.nanoeval/final_message.txt")
answer = final.read_text()
answered = Path("/tests/.nanoeval/judge-response.json")


def git(*arguments):
    done = subprocess.run(
        ["git", "-c", "safe.directory=*", "-C", case["workdir"], *arguments],
        capture_output=True,
        text=True,
    )
    if done.returncode != 0:
        sys.exit("git " + " ".join(arguments) + " failed: " + done.stderr.strip())
    return done.stdout


def finish(reward, evidence):
    (logs / "judgments.json").write_text(json.dumps(evidence, indent=2) + "\n")
    (logs / "reward.txt").write_text(str(reward) + "\n")
    sys.exit(0)


head = git("rev-parse", "HEAD").strip()
if head != case["base_commit"]:
    sys.exit("the repository is at " + head + ", not at the task's base commit " + case["base_commit"])
changed = git("status", "--porcelain", "--untracked-files=no").splitlines()
evidence = {
    "benchmark": "swe-atlas-qna-aa",
    "task_id": case["id"],
    "answer_chars": len(answer),
    "tracked_changes": changed,
}
if changed:
    finish(0, {**evidence, "outcome": "tracked repository files changed"})
if not answer.strip():
    finish(0, {**evidence, "outcome": "no answer"})

answer_date = (
    datetime.datetime.fromtimestamp(final.stat().st_mtime, datetime.timezone.utc).date().isoformat()
)
judge = case["judge"]


def prompt(criterion):
    return (
        judge["system_prompt"]
        + "\n"
        + judge["user_prompt_template"].format(
            problem_statement=case["prompt"],
            model_answer=answer,
            answer_date=answer_date,
            title=json.dumps(criterion["title"]),
        )
    )


if not answered.exists():
    (logs / "judge-request.json").write_text(
        json.dumps(
            {
                "requests": [
                    {"id": "c" + str(index), "prompt": prompt(criterion), "copies": judge["votes"]}
                    for index, criterion in enumerate(case["rubric"])
                ]
            }
        )
        + "\n"
    )
    sys.exit(0)


def vote(text):
    cleaned = re.sub(r"^\s*```(?:json)?\s*|\s*```\s*$", "", text, flags=re.IGNORECASE)
    try:
        document = json.loads(cleaned)
    except ValueError:
        return None
    if (
        not isinstance(document, dict)
        or set(document) != {"reason", "evidence", "verdict"}
        or not isinstance(document["reason"], str)
        or not isinstance(document["evidence"], list)
        or not all(isinstance(quote, str) for quote in document["evidence"])
        or document["verdict"] not in ("YES", "NO")
    ):
        return None
    return document["verdict"]


responses = {
    response["id"]: response["text"]
    for response in json.loads(answered.read_text())["responses"]
}
majority = judge["votes"] // 2 + 1
judgments = []
unscored = []
for index, criterion in enumerate(case["rubric"]):
    texts = [responses["c" + str(index) + "-" + str(copy + 1)] for copy in range(judge["votes"])]
    votes = [vote(text) for text in texts]
    yes = votes.count("YES")
    no = votes.count("NO")
    verdict = "YES" if yes >= majority else "NO" if no >= majority else None
    if verdict is None:
        unscored.append(criterion["id"])
    met = None if verdict is None else (verdict == "NO") == criterion["negative"]
    judgments.append(
        {"criterion": criterion, "votes": votes, "verdict": verdict, "met": met, "texts": texts}
    )
evidence = {**evidence, "answer_date": answer_date, "judgments": judgments}
if unscored:
    (logs / "judgments.json").write_text(json.dumps(evidence, indent=2) + "\n")
    sys.exit("no majority of valid votes for criteria " + ", ".join(unscored))
met = sum(1 for judgment in judgments if judgment["met"])
finish(
    1 if met == len(judgments) else 0,
    {**evidence, "outcome": str(met) + " of " + str(len(judgments)) + " criteria met"},
)
