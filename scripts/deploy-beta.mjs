/**
 * β版のデプロイ（infrastructure-design.md §2・docs/deploy.md）。
 * GitHub Actions の「Deploy」（.github/workflows/deploy.yml）から動かす。AWS には OIDC でログイン済み。
 *   node scripts/deploy-beta.mjs zone   … 初めの1回：サブドメインのホストゾーンだけを作り、NS レコードを出す
 *   node scripts/deploy-beta.mjs deploy … イメージを作って送り、構成とアプリを新しくする
 * リポジトリは公開で、実行の記録も誰でも読める。アカウントの番号・ドメインなどは、出す前に伏せる。
 */
import { spawn } from "node:child_process";
import { resolveNs } from "node:dns/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const CDK_DIR = join(ROOT, "infra", "cdk");
const NAME = "KaeriuchiBeta";
const REGION = "ap-northeast-1";

const { env } = process;
/** GitHub の環境「beta」の秘密の設定。画面には出さない */
const PRIVATE = [
  "KAERIUCHI_AWS_ACCOUNT",
  "KAERIUCHI_DOMAIN",
  "KAERIUCHI_ALERT_EMAIL",
  "KAERIUCHI_OPERATOR_NAME",
];

/** 出す前に伏せる（GitHub も秘密の値を伏せるが、小文字にした形や、親のドメインは伏せないため） */
const hidden = PRIVATE.flatMap((key) => {
  const value = env[key]?.trim();
  if (!value) return [];
  if (key !== "KAERIUCHI_DOMAIN") return [value];
  const parent = value.split(".").slice(1).join(".");
  return parent.includes(".") ? [value, parent] : [value];
}).sort((a, b) => b.length - a.length);
const pattern = new RegExp(
  [
    "arn:aws[^\\s\"',)]*",
    ...hidden.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
  ].join("|"),
  "gi",
);
const redact = (s) => s.replace(pattern, "***");
const say = (s) => console.log(redact(s));

class DeployError extends Error {}
const fail = (message) => {
  throw new DeployError(message);
};

/** コマンドを動かす。capture なら標準出力を返し、そうでなければ伏せながら画面に出す */
function run(command, args, { cwd = ROOT, input, capture = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    if (input !== undefined) child.stdin.end(input);
    let out = "";
    if (capture) {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d) => {
        out += d;
      });
    } else createInterface({ input: child.stdout }).on("line", say);
    createInterface({ input: child.stderr }).on("line", say);
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(out.trim())
        : reject(new DeployError(`${command} が失敗したので、ここで止めます`)),
    );
  });
}
const aws = (...args) =>
  run("aws", [...args, "--output", "text"], { capture: true });
const cdkDeploy = (...stacks) =>
  run(
    join(CDK_DIR, "node_modules", ".bin", "cdk"),
    [
      "deploy",
      ...stacks.map((s) => `${NAME}-${s}`),
      // 続けるかは、GitHub の環境「beta」の承認で決める（ここでは聞けない）
      "--require-approval",
      "never",
      "--progress",
      "events",
    ],
    { cwd: CDK_DIR },
  );
const output = async (stack, key) =>
  (await aws(
    "cloudformation",
    "describe-stacks",
    "--stack-name",
    `${NAME}-${stack}`,
    "--query",
    `Stacks[0].Outputs[?OutputKey=='${key}'].OutputValue`,
  )) || fail(`${NAME}-${stack} の ${key} が読めません`);

const nameServers = async () =>
  (await output("Zone", "NameServers"))
    .split(/[\s,]+/)
    .map((s) => s.replace(/\.$/, "").toLowerCase())
    .sort();

async function deployZone() {
  await cdkDeploy("Zone");
  say(
    "\nいまの DNS に、かえりうち用のサブドメインの NS レコードとして足す4行：",
  );
  say((await nameServers()).join("\n"));
}

async function deployApp(domain) {
  const tag = await run("git", ["rev-parse", "--short=12", "HEAD"], {
    capture: true,
  });
  env.KAERIUCHI_IMAGE_TAG = tag;

  // NS が反映されていないと、証明書の確認が終わらず、デプロイが止まったままになる
  const wanted = await nameServers();
  const found = (await resolveNs(domain).catch(() => [])).map((s) =>
    s.toLowerCase(),
  );
  if (!wanted.every((ns) => found.includes(ns)))
    fail(
      `NS レコードが、まだ反映されていません。いまの DNS に次の4行があるか確かめて、時間をおいてください：\n${wanted.join("\n")}`,
    );

  // 1. イメージの置き場所
  await cdkDeploy("Repo");
  // 2. イメージ（同じコミットのものがあれば作らない）
  await pushImage(await output("Repo", "RepositoryUri"), tag);
  // 3. 構成とアプリ
  await cdkDeploy("Zone", "Repo", "Network", "Mail", "Data", "App", "Ops");
  // 4. 新しい版が動いているかを確かめる
  await aws(
    "ecs",
    "wait",
    "services-stable",
    "--cluster",
    await output("App", "ClusterName"),
    "--services",
    await output("App", "ServiceName"),
  );
  const res = await fetch(`https://${domain}/api/health`);
  if (!res.ok) fail(`アプリが応答しません（${res.status}）`);
  const { version } = await res.json();
  if (version !== tag)
    fail(`動いている版（${version}）が、デプロイした版（${tag}）と違います`);
  say(`\nデプロイしました（${tag}）`);
}

async function pushImage(repository, tag) {
  const [registry, name] = repository.split(/\/(.*)/);
  const tags = await aws(
    "ecr",
    "list-images",
    "--repository-name",
    name,
    "--filter",
    "tagStatus=TAGGED",
    "--query",
    "imageIds[].imageTag",
  );
  if (tags.split(/\s+/).includes(tag)) {
    say(`イメージ ${tag} は送ってあります`);
    return;
  }
  // 動かす機械と同じ Graviton（arm64）の上で作る
  await run("docker", [
    "build",
    "--platform",
    "linux/arm64",
    "--build-arg",
    `GIT_SHA=${tag}`,
    "-t",
    `${repository}:${tag}`,
    ".",
  ]);
  await run(
    "docker",
    ["login", "--username", "AWS", "--password-stdin", registry],
    { input: await aws("ecr", "get-login-password") },
  );
  await run("docker", ["push", `${repository}:${tag}`]);
}

try {
  const step = process.argv[2];
  if (!["zone", "deploy"].includes(step))
    fail(`知らない手順です：${step}（zone・deploy のどちらか）`);
  const missing = PRIVATE.filter((key) => !env[key]?.trim());
  if (missing.length > 0)
    fail(
      `GitHub の環境「beta」の秘密の設定が足りません：${missing.join("、")}`,
    );
  process.loadEnvFile(join(CDK_DIR, "beta.env"));
  Object.assign(env, {
    AWS_REGION: REGION,
    AWS_DEFAULT_REGION: REGION,
    AWS_PAGER: "",
  });
  // アカウントの取り違えを防ぐ
  const account = await aws("sts", "get-caller-identity", "--query", "Account");
  if (account !== env.KAERIUCHI_AWS_ACCOUNT.trim())
    fail("ログインしたアカウントが、KAERIUCHI_AWS_ACCOUNT と違います");
  env.CDK_DEFAULT_ACCOUNT = account;
  env.CDK_DEFAULT_REGION = REGION;

  if (step === "zone") await deployZone();
  else await deployApp(env.KAERIUCHI_DOMAIN.trim().toLowerCase());
} catch (e) {
  console.error(
    redact(`\n${e instanceof DeployError ? e.message : (e?.stack ?? e)}`),
  );
  process.exitCode = 1;
}
