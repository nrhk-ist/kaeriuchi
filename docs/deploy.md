# β版のデプロイ（GitHub から）

かえりうちの AWS の構成（`infra/cdk/`）と、アプリの入れ替えの手順です。
**デプロイは GitHub Actions の「Deploy」から行います**（2026-12-26 に決定）。GitHub は、鍵を持たずに AWS に一時的にログインします（OIDC）。PC に道具は要りません。

構成の中身は `aidlc-docs/construction/u8-login-sync/infrastructure-design/infrastructure-design.md` を見てください。

## 守り

- **`main` へのマージが、デプロイの承認になる**。`main` には、テストに全部通った PR だけが入る（直接は入れられない）
- `main` からの実行だけが AWS に入れる（GitHub の環境と、AWS のロールの両方で確かめる）
- リポジトリは公開なので、**実行の記録は誰でも読める**。アカウントの番号・ドメイン・メールアドレス・名前は、秘密の設定に入れ、記録でも伏せる
- マージすると、`main` のコードが AWS の構成を変えられる（`cdk bootstrap` のロールは強い権限を持つ）。**何が変わるかを、マージの前の PR で確かめる**（構成の変わり目は `infra/cdk/test/__snapshots__` に出る）

## 1. 最初の準備（AWS とリポジトリの担当が、1回だけ）

PC に要るもの：GitHub CLI（`gh`。リポジトリの管理者でログイン）・AWS CLI v2・Node.js。

### 1-1. GitHub の守りを作る（`main` は PR だけ・環境「beta」は `main` だけ）

**AWS のロールより先に作ります。**

```bash
gh api -X POST repos/norinorinoripee/kaeriuchi/rulesets --input infra/github/ruleset-main.json
```

```bash
gh api -X PUT repos/norinorinoripee/kaeriuchi/environments/beta --input infra/github/environment-beta.json
```

```bash
gh api -X POST repos/norinorinoripee/kaeriuchi/environments/beta/deployment-branch-policies -f name=main
```

### 1-2. 秘密の設定を入れる

動かすと値を聞かれるので、入力します（画面にも記録にも残りません）。

```bash
gh secret set KAERIUCHI_AWS_ACCOUNT --env beta --repo norinorinoripee/kaeriuchi
```

```bash
gh secret set KAERIUCHI_DOMAIN --env beta --repo norinorinoripee/kaeriuchi
```

```bash
gh secret set KAERIUCHI_ALERT_EMAIL --env beta --repo norinorinoripee/kaeriuchi
```

```bash
gh secret set KAERIUCHI_OPERATOR_NAME --env beta --repo norinorinoripee/kaeriuchi
```

| 名前 | 値 |
|---|---|
| `KAERIUCHI_AWS_ACCOUNT` | AWS のアカウントの番号（12けた） |
| `KAERIUCHI_DOMAIN` | かえりうち用のサブドメイン（例：`kaeriuchi.example.jp`。小文字で） |
| `KAERIUCHI_ALERT_EMAIL` | 費用とアラームの知らせの宛先 |
| `KAERIUCHI_OPERATOR_NAME` | 同意の文とプライバシーポリシーに出す運営者の名前（個人） |

### 1-3. CDK の準備（AWS に、デプロイ用の置き場所とロールを作る）

```bash
npx aws-cdk@2.1152.0 bootstrap aws://（アカウントの番号）/ap-northeast-1 --profile personal
```

### 1-4. GitHub が使うロールを作る

```bash
aws cloudformation deploy --stack-name KaeriuchiGitHubDeploy --template-file infra/aws/github-deploy-role.yaml --capabilities CAPABILITY_NAMED_IAM --region ap-northeast-1 --profile personal
```

「Provider … already exists」と出たら、このアカウントには GitHub のログインの設定がもうあります。失敗したスタックを消してから、最後に `--parameter-overrides CreateOidcProvider=false` を付けて、もう一度動かします。

### 1-5. デプロイを始める

マージのたびに動くようにして、1回目を動かします。

```bash
gh variable set DEPLOY_ON_MERGE --body true --repo norinorinoripee/kaeriuchi
```

```bash
gh workflow run deploy.yml --ref main --repo norinorinoripee/kaeriuchi
```

Bedrock の準備（モデルを1回呼び出す・データの保持・呼び出しの記録）は `docs/aws-account-setup.md` の 1・2 にあります。

## 2. 初めての1回だけ

### 2-1. サブドメインを Route 53 に任せる

1回目のデプロイは、サブドメインの置き場所（月 約80円）だけを作り、NS レコード（4行）を出して止まります（失敗の印が付きますが、正しい動きです）。

出た4行を、いまお使いの DNS（ドメインを取ったところ）に、**かえりうち用のサブドメインの NS レコード**として足します。ドメイン本体のレコード（メールなど）は変えません。

反映（数分〜数時間）のあとに、もう一度動かすと、最後まで進みます。

### 2-2. SES の「試しの状態」を外す申請

SES のコンソール（東京リージョン）→「アカウントダッシュボード」→「本番アクセスをリクエスト」から申請します。用途は「保護者のログイン用のリンクを送るメールだけ。1日に数十通」と書きます。数日かかることがあります。
外れるまでは、SES で確認したアドレスにしかメールが届きません（自分のアドレスで試すことはできます）。

## 3. デプロイ（毎回）

**PR を `main` にマージすると、動いているβ版が自動で新しくなります。** ボタンも承認も要りません。文書だけの変更では始まりません。失敗したときは、「Actions」の「Deploy」からやり直せます。

進む順番は次のとおりです。

1. NS が反映されているかを確かめ、イメージの置き場所（ECR）を用意する
2. アプリのイメージを作り、コミットの番号のタグで送る（同じものがあれば作らない）
3. 構成とアプリを新しくする（`cdk deploy`）
4. 新しい版が動き、`/api/health` の版がコミットと同じかを確かめる

アプリが起動するたびに、先に表の形を新しくします（同じタスクの中で、移行が終わってからアプリが起動します）。動かなかったときは、ECS が自動で前の版に戻します。

AI のモデルを替えるときは、`infra/cdk/beta.env` のモデル ID を書き換えて `main` に入れ、デプロイします。

## 4. 確かめるところ

- **ログ**：CloudWatch Logs の `KaeriuchiBeta-App-Logs...`（`app`・`migrate`・`purge`）。30日で消えます
- **毎日の削除**：日本時間 3:17 に動きます（`purge` のログに、消した数だけが出ます）
- **費用**：月 65 USD（約1万円）の 80%・100% と、見込みで 100% を超えたら、メールで知らせます。AWS Budgets はドルで数えます
- **アラーム**：アプリの 5xx・ヘルスチェック・データベースの CPU と空き容量。初めに届く「SNS の購読の確認」のメールで、確認のリンクを押してください

## 5. 困ったとき

| ようす | 見るところ |
|---|---|
| `cdk deploy` が証明書のところで止まる | NS が反映されていない（2-1） |
| 「AWS にログイン」で失敗する | 1-4 のロールがあるか。秘密の設定のアカウントの番号。`main` から動かしているか |
| ログインのメールが届かない | SES の試しの状態（2-2）。迷惑メールのフォルダ。SES の「抑制リスト」 |
| タスクがすぐ止まる | `migrate` のログ（データベースにつながらない・移行の失敗）。`app` のログ（設定の不足は起動のときにエラーで出る） |
| AI が使えない | `/api/health/ready`。Bedrock のモデルを1回呼び出したか（Qwen など）・呼び出しの記録の設定 |

## 6. 消すとき・戻すとき

動いている間は、使わなくても月 約7,000円かかります（ロードバランサー・データベース・アプリ）。使わない間は、次の1つで全部消せます（20〜30分くらい）。

```bash
gh workflow run destroy.yml --ref main -f confirm=delete-beta --repo norinorinoripee/kaeriuchi
```

GitHub の「Actions」→「Destroy」→「Run workflow」からでも同じです。

- **登録した人・子どもの記録も、バックアップも全部消えます。元には戻せません**
- 普段はデータベースを消せない設定（削除保護）で守っていて、この手順のときだけ自動で外します
- 残るもの：サブドメインの置き場所（月 約80円。残すと、NS の登録をやり直さなくてよい）、メールの送信元の設定（無料）、ログ（30日で中身が消える）、`cdk bootstrap` の置き場所とロール（ほぼ無料）
- 途中で失敗したら、もう一度同じものを動かします

戻すときは「Deploy」を手で動かします。空の状態から始まり、NS と SES の準備はやり直しません（SNS の購読の確認のメールは、もう一度届きます）。

```bash
gh workflow run deploy.yml --ref main --repo norinorinoripee/kaeriuchi
```

消してある間は、`main` にマージしても作られません。
