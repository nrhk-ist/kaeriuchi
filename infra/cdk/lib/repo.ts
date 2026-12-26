import {
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
} from "aws-cdk-lib";
import * as codebuild from "aws-cdk-lib/aws-codebuild";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as logs from "aws-cdk-lib/aws-logs";
import * as s3 from "aws-cdk-lib/aws-s3";
import type { Construct } from "constructs";

/** ソースを送る場所の名前（scripts/deploy-beta.mjs と同じ） */
const SOURCE_KEY = "source.zip";

/**
 * Repo：アプリのイメージの置き場所（ECR）と、イメージを作るところ（CodeBuild）。
 * 手元の PC に Docker がなくてもデプロイできるように、イメージは AWS の中で作る（2026-12-26 に決定）。
 * サービスより先にイメージを送れるように、別のスタックにする（最初のデプロイの順番・docs/deploy.md）
 */
export class RepoStack extends Stack {
  readonly repository: ecr.Repository;

  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);
    this.repository = new ecr.Repository(this, "App", {
      // 同じタグを上書きしない（どのコミットのイメージかが変わらない）
      imageTagMutability: ecr.TagMutability.IMMUTABLE,
      imageScanOnPush: true,
      encryption: ecr.RepositoryEncryption.AES_256,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [
        { description: "古いイメージは20個まで残す", maxImageCount: 20 },
      ],
    });

    // コミットした版のソース（zip）を、手元の PC から送る場所。使い終わったら消える
    const sources = new s3.Bucket(this, "Sources", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      lifecycleRules: [
        {
          expiration: Duration.days(1),
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
      ],
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // Graviton（arm64）の小さい機種。月100分までは無料（AWS の CodeBuild の料金のページ、2026-12-26 に確認）
    const builder = new codebuild.Project(this, "ImageBuild", {
      description: "kaeriuchi: build the app image (arm64) and push it to ECR",
      source: codebuild.Source.s3({ bucket: sources, path: SOURCE_KEY }),
      environment: {
        buildImage: codebuild.LinuxArmBuildImage.AMAZON_LINUX_2023_STANDARD_3_0,
        computeType: codebuild.ComputeType.SMALL,
        privileged: true, // CodeBuild の中で docker build を動かすため
      },
      environmentVariables: {
        REPOSITORY_URI: { value: this.repository.repositoryUri },
      },
      timeout: Duration.minutes(30),
      logging: {
        cloudWatch: {
          logGroup: new logs.LogGroup(this, "ImageBuildLogs", {
            retention: logs.RetentionDays.ONE_MONTH,
            removalPolicy: RemovalPolicy.DESTROY,
          }),
        },
      },
      buildSpec: codebuild.BuildSpec.fromObject({
        version: "0.2",
        phases: {
          build: {
            // 途中で失敗したら、そこで止まる。IMAGE_TAG はデプロイのたびに渡す（コミットの番号）
            commands: [
              'test -n "$IMAGE_TAG"',
              'aws ecr get-login-password | docker login --username AWS --password-stdin "$' +
                '{REPOSITORY_URI%%/*}"',
              // 元のイメージは ECR Public の写しから取る（Docker Hub は、共有の IP だと回数の上限にかかりやすい）
              'docker build --build-arg NODE_IMAGE=public.ecr.aws/docker/library/node --build-arg GIT_SHA="$IMAGE_TAG" -t "$REPOSITORY_URI:$IMAGE_TAG" .',
              'docker push "$REPOSITORY_URI:$IMAGE_TAG"',
            ],
          },
        },
      }),
    });
    this.repository.grantPullPush(builder);

    new CfnOutput(this, "RepositoryUri", {
      value: this.repository.repositoryUri,
    });
    new CfnOutput(this, "SourceBucket", { value: sources.bucketName });
    new CfnOutput(this, "ImageBuildProject", { value: builder.projectName });
  }
}
