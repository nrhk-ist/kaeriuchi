# AWS アカウントの用意（Bedrock につなぐまで）

かえりうちの AI（Amazon Bedrock）を、新しい AWS アカウントで使えるようにするまでの手順です。
会社に所属している間は社用のアカウント、そのあとは個人用のアカウントを使う前提で、**どちらのアカウントでも同じ手順**で用意できるようにしています。

> 本物の Bedrock を使わなくても、開発は偽物の AI（`AI_PROVIDER=mock`、何も設定しないときの値）で全部動きます。

## 0. 先に確かめること（社用のアカウントの場合）

- 子どもの宿題の写真（切り抜いたもの）を、そのアカウントの Bedrock に送ってよいか（会社のデータの扱いの決まり）
- 会社の資源で作ったもの（コード、利用者のデータ）の権利がどうなるか。辞めたあとに個人用のアカウントへ移せるか
- そのアカウントの「モデルの呼び出しの記録」の設定を、会社の管理者が決めていないか（下の 2）。決まっていて合わないときは、かえりうち専用のアカウントを用意してもらう

## 1. 使うモデルを確かめる

2026-12-26 に AWS の資料で確かめた内容です（モデルの ID・提供の状況は変わることがあります）。

| モデル | ID | 処理する場所 | 使い道（2026-12-26 の評価から） |
|---|---|---|---|
| Amazon Nova 2 Lite | `jp.amazon.nova-2-lite-v1:0` | 東京・大阪 | 問題の生成 |
| Qwen3-VL 235B | `qwen.qwen3-vl-235b-a22b` | 東京 | 写真の解析・検証・採点 |

- リージョンは **東京（ap-northeast-1）** にする
- リージョンをまたぐ ID は **`jp.`（東京・大阪だけ）だけ使える**。`global.`・`apac.` などは国外で処理されることがあるため、アプリもデプロイも止まる
- 「モデルアクセス」の申請は要らない（通常のリージョンでは画面がなくなった）。コンソールの「モデルカタログ」でモデルを選び、プレイグラウンドで一度話しかけて、答えが返れば使える
- Qwen のような AWS 以外の会社のモデルは、**最初の1回の呼び出しで自動的に契約される**。AWS Marketplace の権限（管理者なら持っている）と、有効な支払い方法が要る。アプリの権限には Marketplace を入れていないので、**デプロイの前に、自分の PC かプレイグラウンドで1回呼び出しておく**

### AWS に入力を残さない設定にする

選ぶモデルを間違えても入力が AWS に残らないように、データの保持を「なし」にします（リージョンごとの設定）。

```bash
aws bedrock put-account-data-retention --mode none --region ap-northeast-1 --profile personal
```

```bash
aws bedrock get-account-data-retention --region ap-northeast-1 --profile personal
```

これは AWS 側の保持の設定です。次の「呼び出しの記録」（自分のアカウントに30日残す文字の記録）とは別です。

## 2. モデルの呼び出しの記録を設定する

Bedrock の「設定」→「モデルの呼び出しの記録」で、次のようにします（アカウントとリージョンごとに1つの設定です）。

| 項目 | 値 |
|---|---|
| 記録 | オン |
| テキスト | オン（不正利用の調査や監査のため） |
| **画像** | **オフ（子どもの宿題の写真を残さない）** |
| 埋め込み・動画・音声 | オフ |
| 送り先 | 東京リージョンの CloudWatch Logs |
| ロググループ | KMS で暗号化する。**保持期間 30日**。見られるのは監査用の役割だけにする |

画像がオンになっていると、アプリは AI の API を止めます（`/api/health/ready` に理由が出ます）。

## 3. 権限（IAM）を作る

- `infra/aws/iam-policy-bedrock.json` を元に、ポリシーを作る。`REPLACE_WITH_ACCOUNT_ID`（3か所）をアカウント ID に書き換える。1 の表と違うモデルを使うときは、モデル ID も書き換える
- このポリシーを付けたロール（IAM Identity Center なら権限セット）を作る
- アクセスキーは作らない（SSO を使う）

## 4. 自分の PC で、AWS のプロファイルを作る

```bash
aws configure sso --profile company
```

個人用のアカウントなら `--profile personal` にします。ログインし直すときは次のとおりです。

```bash
aws sso login --profile company
```

## 5. アプリの設定

```bash
cp .env.company.example .env.local
```

個人用のアカウントなら `.env.personal.example` をコピーします（1 の表のモデル ID が入っています）。`BEDROCK_REASONING_*` は、答える前に考える量です（`low`・`medium` にすると正確になりますが、時間と費用が増えます）。使えるのは Nova 2 と、いまの Claude（4.6 から）で、ほかのモデルでは無視されます。`.env.local` はリポジトリに入りません。

## 6. つながり先を確かめる

```bash
pnpm dev
```

http://localhost:3000/api/health/ready を開いて、次を確かめます。

- `aws.accountLast4`：**つなぎたいアカウントの末尾4桁か**（社用と個人用の取り違えを防ぐ）
- `aws.region`：`ap-northeast-1`
- `aws.invocationLogging.imageDataDeliveryEnabled`：`false`
- `aws.invocationLogging.retentionDays`：30 以下
- `warnings`：空

## 7. 評価を動かす（費用がかかります）

```bash
pnpm eval --provider bedrock --suite analyze
```

```bash
pnpm eval --provider bedrock --suite generate
```

モデルを比べるときは、`.env.local` を書き換えずに、モデルを指定して動かせます。

写真の読み取り（Nova と Qwen）：

```bash
pnpm eval --provider bedrock --suite analyze --model jp.amazon.nova-2-lite-v1:0
```

```bash
pnpm eval --provider bedrock --suite analyze --model jp.amazon.nova-2-lite-v1:0 --reasoning low
```

```bash
pnpm eval --provider bedrock --suite analyze --model qwen.qwen3-vl-235b-a22b
```

問題の生成（検証役が Nova のときと、Qwen のとき）：

```bash
pnpm eval --provider bedrock --suite generate --model jp.amazon.nova-2-lite-v1:0 --reasoning low
```

```bash
pnpm eval --provider bedrock --suite generate --model jp.amazon.nova-2-lite-v1:0 --verify-model qwen.qwen3-vl-235b-a22b --reasoning low
```

結果は `evals/reports/` に出ます（どのモデルで動かしたかも入ります）。プロンプトやモデルを変えたときは、結果を PR に貼ってください。1件あたりの費用の目標は 10円以内です。

## モデルを替えるとき（Claude が使えるようになったときなど）

**書き換えるのは `BEDROCK_MODEL_*` のモデル ID だけ**です。モデルごとの頼み方の違い（`server/ai/models.ts`）と AWS の権限（CDK）は、ID から自動で決まります。`BEDROCK_REASONING_*` はそのままで動きます。

| モデル | ID（2026-12-26 に AWS の資料で確認） |
|---|---|
| Claude Haiku 5.5 | `jp.anthropic.claude-haiku-5-5` |
| Claude Sonnet 5.5 | `jp.anthropic.claude-sonnet-5-5` |

1. プレイグラウンドで1回話しかけて、使えることを確かめる
2. 上の 7 のコマンドに `--model <新しい ID>` を付けて、評価する
3. よければ `infra/cdk/beta.env`（β版）と `.env.local`（自分の PC）のモデル ID を書き換えて、デプロイし直す

- `jp.` の付いた ID を使う。付いていない Claude の ID は、東京からは呼べない
- Claude Sonnet 5.6 は、東京からは `global.`（国外で処理されることがある）しかないので使えない。`jp.` が出れば、ID だけで替えられる
- いまの Claude は、考えるのを止められないものがあるので、`off` でも少しだけ考える（`low` と同じ）。その分の費用がかかる
- 自分の PC から評価するとき、`infra/aws/iam-policy-bedrock.json` の権限を使っているなら、その中のモデル ID も書き換える
- 費用の目安は `server/ai/pricing.json` にある。新しいモデルは、AWS の料金のページの単価に直す（なければ費用が出ないだけで、動きは変わらない）

## アカウントを移すとき（社用 → 個人用）

1. 新しいアカウントで 1〜4 を行う（プロファイル名は `personal`）
2. `.env.personal.example` を `.env.local` にコピーし、モデル ID を入れる
3. 6 で、末尾4桁が新しいアカウントになっていることを確かめる

クラウドに保存した利用者のデータ（U8 以降）を移す手順は、U8 で書きます。
