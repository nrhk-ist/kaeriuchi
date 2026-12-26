/**
 * β版のデプロイ（infrastructure-design.md §2・docs/deploy.md）。あなたの手元の PC から動かす。
 * Windows・Mac・Linux のどれでも、Docker なしで動く（イメージは AWS の CodeBuild で作る）。
 *   pnpm run deploy:beta check     … 設定とログインを確かめるだけ（AWS には何も作らない）
 *   pnpm run deploy:beta bootstrap … 初めの1回：CDK の準備
 *   pnpm run deploy:beta zone      … 初めの1回：サブドメインのホストゾーンだけを作り、NS レコードを出す
 *   pnpm run deploy:beta           … イメージを作り、構成とアプリを新しくする
 * 設定は ~/.kaeriuchi-beta.env から読む（シェルで設定した値を優先する）。リポジトリの中には置かない。
 * 認証情報はファイルにも画面にも出さない（AWS_PROFILE のログインを使う）。
 */
import { spawnSync } from "node:child_process";
import { resolveNs } from "node:dns/promises";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const CDK_DIR = join(ROOT, "infra", "cdk");
const NAME = "KaeriuchiBeta";
const REGION = "ap-northeast-1";
const STEPS = ["check", "bootstrap", "zone", "all"];

function fail(message) {
  console.error(`\n${message}`);
  process.exit(1);
}

/** コマンドを動かす。画面にそのまま出す。失敗したら、そこで止める */
function run(command, args, options = {}) {
  const r = spawnSync(command, args, {
    cwd: ROOT,
    stdio: "inherit",
    ...options,
  });
  if (r.error?.code === "ENOENT")
    fail(`${command} が見つかりません（docs/deploy.md の 0）`);
  if (r.error) fail(`${command} を動かせません：${r.error.message}`);
  if (r.status !== 0) fail(`${command} が失敗したので、ここで止めます`);
  return r.stdout?.trim() ?? "";
}
/** コマンドの出力を受け取る（エラーの文は画面に出す） */
const read = (command, args) =>
  run(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
const aws = (...args) => read("aws", [...args, "--output", "text"]);
const awsJson = (...args) =>
  JSON.parse(read("aws", [...args, "--output", "json"]));
/** pnpm を通さずに動かす（Windows の pnpm.cmd は、シェルなしでは動かせないため） */
const cdk = (...args) =>
  run(
    process.execPath,
    [join(CDK_DIR, "node_modules", "aws-cdk", "bin", "cdk"), ...args],
    { cwd: CDK_DIR },
  );
const output = (stack, key) => {
  const value = aws(
    "cloudformation",
    "describe-stacks",
    "--stack-name",
    `${NAME}-${stack}`,
    "--query",
    `Stacks[0].Outputs[?OutputKey=='${key}'].OutputValue`,
  );
  if (!value) fail(`${NAME}-${stack} の ${key} が読めません`);
  return value;
};

const step = process.argv[2] ?? "all";
if (!STEPS.includes(step))
  fail(`知らない手順です：${step}（${STEPS.join("・")} のどれか）`);

// 設定を読む
const envFile =
  process.env.KAERIUCHI_ENV_FILE ?? join(homedir(), ".kaeriuchi-beta.env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const missing = [
  "AWS_PROFILE",
  "KAERIUCHI_AWS_ACCOUNT",
  "KAERIUCHI_DOMAIN",
  "KAERIUCHI_ALERT_EMAIL",
  "KAERIUCHI_OPERATOR_NAME",
  "BEDROCK_MODEL_ANALYZE",
  "BEDROCK_MODEL_GENERATE",
  "BEDROCK_MODEL_VERIFY",
  "BEDROCK_MODEL_GRADE",
].filter((key) => !process.env[key]?.trim());
if (missing.length > 0)
  fail(
    `設定が足りません：${missing.join("、")}\n${envFile} に書いてください（docs/deploy.md の 1）`,
  );
const domain = process.env.KAERIUCHI_DOMAIN.trim().toLowerCase();
Object.assign(process.env, {
  AWS_REGION: REGION,
  AWS_DEFAULT_REGION: REGION,
  AWS_PAGER: "",
});

// 社用と個人用のアカウントの取り違えを防ぐ（番号は画面に出さない）
const account = aws("sts", "get-caller-identity", "--query", "Account");
if (account !== process.env.KAERIUCHI_AWS_ACCOUNT.trim())
  fail(
    `いまのプロファイル（${process.env.AWS_PROFILE}）のアカウントが、KAERIUCHI_AWS_ACCOUNT と違います`,
  );
process.env.CDK_DEFAULT_ACCOUNT = account;
process.env.CDK_DEFAULT_REGION = REGION;

console.log("CDK の道具をそろえます");
run("pnpm", ["install", "--frozen-lockfile", "--silent"], {
  cwd: CDK_DIR,
  shell: process.platform === "win32",
});

if (step === "check") {
  cdk("synth", "--quiet");
  console.log("\n設定とログインは大丈夫です。AWS には、まだ何も作っていません");
} else if (step === "bootstrap") {
  cdk("bootstrap", `aws://${account}/${REGION}`);
} else if (step === "zone") {
  cdk("deploy", `${NAME}-Zone`, "--require-approval", "broadening");
  console.log(
    `\n次の NS レコードを、いまの DNS の「${domain}」に足してください：`,
  );
  console.log(nameServers().join("\n"));
} else {
  await deploy();
}

function nameServers() {
  return output("Zone", "NameServers")
    .split(/[\s,]+/)
    .map((s) => s.replace(/\.$/, "").toLowerCase())
    .sort();
}

async function deploy() {
  if (read("git", ["status", "--porcelain"]))
    fail(
      "コミットしていない変更があります。デプロイするのはコミットした版だけです",
    );
  const tag = read("git", ["rev-parse", "--short=12", "HEAD"]);
  process.env.KAERIUCHI_IMAGE_TAG = tag;

  // NS が反映されていないと、証明書の確認が終わらず、デプロイが止まったままになる
  const wanted = nameServers();
  const found = (await resolveNs(domain).catch(() => [])).map((s) =>
    s.toLowerCase(),
  );
  if (!wanted.every((ns) => found.includes(ns)))
    fail(
      `NS レコードが、まだ反映されていません。いまの DNS の「${domain}」に、次の4行があるか確かめて、時間をおいてください：\n${wanted.join("\n")}`,
    );

  // 1. イメージの置き場所と、作るところ
  cdk("deploy", `${NAME}-Repo`, "--require-approval", "broadening");
  // 2. イメージ（同じコミットのものがあれば作らない）
  await buildImage(tag);
  // 3. 構成とアプリ（権限や通信の許可が広がる変更があれば、続けるかを聞かれる）
  cdk("deploy", "--all", "--require-approval", "broadening");
  // 4. 新しい版が動いているかを確かめる
  run("aws", [
    "ecs",
    "wait",
    "services-stable",
    "--cluster",
    output("App", "ClusterName"),
    "--services",
    output("App", "ServiceName"),
  ]);
  const res = await fetch(`https://${domain}/api/health`);
  if (!res.ok) fail(`アプリが応答しません（${res.status}）`);
  const { version } = await res.json();
  if (version !== tag)
    fail(`動いている版（${version}）が、デプロイした版（${tag}）と違います`);
  console.log(`\nデプロイしました：https://${domain}（${tag}）`);
}

async function buildImage(tag) {
  const repository = output("Repo", "RepositoryUri").split("/").slice(1);
  const images = awsJson(
    "ecr",
    "list-images",
    "--repository-name",
    repository.join("/"),
    "--filter",
    "tagStatus=TAGGED",
  );
  if (images.imageIds.some((i) => i.imageTag === tag)) {
    console.log(`イメージ ${tag} は作ってあります`);
    return;
  }

  // コミットした版だけを送る（手元のファイルや .env は入らない）。
  // Windows の git が改行を変えないように、autocrlf を切る
  const dir = mkdtempSync(join(tmpdir(), "kaeriuchi-"));
  const zip = join(dir, "source.zip");
  try {
    run("git", [
      "-c",
      "core.autocrlf=false",
      "archive",
      "--format=zip",
      `--output=${zip}`,
      "HEAD",
    ]);
    run("aws", [
      "s3",
      "cp",
      zip,
      `s3://${output("Repo", "SourceBucket")}/source.zip`,
      "--only-show-errors",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const id = aws(
    "codebuild",
    "start-build",
    "--project-name",
    output("Repo", "ImageBuildProject"),
    "--environment-variables-override",
    `name=IMAGE_TAG,value=${tag},type=PLAINTEXT`,
    "--query",
    "build.id",
  );
  console.log("AWS でイメージを作っています（10分ほど）");
  let phase = "";
  for (;;) {
    await sleep(10_000);
    const [build] = awsJson(
      "codebuild",
      "batch-get-builds",
      "--ids",
      id,
    ).builds;
    if (build.currentPhase !== phase) {
      phase = build.currentPhase;
      console.log(`  ${phase}`);
    }
    if (build.buildStatus === "IN_PROGRESS") continue;
    if (build.buildStatus === "SUCCEEDED") return;
    if (build.logs?.streamName) {
      const { events } = awsJson(
        "logs",
        "get-log-events",
        "--log-group-name",
        build.logs.groupName,
        "--log-stream-name",
        build.logs.streamName,
        "--limit",
        "40",
      );
      console.error(events.map((e) => e.message).join(""));
    }
    fail(`イメージを作れませんでした（${build.buildStatus}）`);
  }
}
