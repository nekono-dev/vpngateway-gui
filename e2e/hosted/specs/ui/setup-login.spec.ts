// 責務: 初期設定の画面の動作確認（stack 群・ui）。管理者を作成するとダッシュボードを表示することを確かめる。
// この群が最初に実行される（初期設定の画面は、管理者が無い間だけ出るため）。

import { test, expect } from "../../fixtures/web";
import { makeAdminCredentials } from "../../fixtures/admin";
import { saveAdmin } from "../../fixtures/stack";

test("初期設定で管理者を作成すると、ダッシュボードを表示する", async ({ watchedPage: page }) => {
  const admin = makeAdminCredentials();
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "初期設定" })).toBeVisible();
  await page.getByLabel("ユーザー名").fill(admin.username);
  await page.getByLabel("パスワード（4文字以上）").fill(admin.password);
  await page.getByLabel("パスワード（確認）").fill(admin.password);
  await page.getByRole("button", { name: "設定する" }).click();
  await expect(page.getByRole("button", { name: "ログアウト" })).toBeVisible();
  await saveAdmin(admin);
});
