// 責務: 初期設定画面（SetupPage）の動作確認。POST /v1/operator をモックし、作成に成功するとログイン状態になることを確かめる。

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ postV1Operator: vi.fn() }));
vi.mock("../../generated/api/default/default", () => api);

const auth = vi.hoisted(() => ({ setAuthenticated: vi.fn() }));
vi.mock("../../contexts/AuthContext", () => ({ useAuth: () => auth }));

const { SetupPage } = await import("./SetupPage");

async function fillAndSubmit(username: string, password: string, passwordConfirm = password) {
  // ユーザー名欄は既定値"admin"が入っているため、一旦クリアしてから入力する。
  await userEvent.clear(screen.getByLabelText("ユーザー名"));
  await userEvent.type(screen.getByLabelText("ユーザー名"), username);
  await userEvent.type(screen.getByLabelText("パスワード（4文字以上）"), password);
  await userEvent.type(screen.getByLabelText("パスワード（確認）"), passwordConfirm);
  await userEvent.click(screen.getByRole("button", { name: "設定する" }));
}

describe("SetupPage", () => {
  beforeEach(() => {
    api.postV1Operator.mockReset();
    auth.setAuthenticated.mockReset();
  });

  it("成功時はsetAuthenticatedを呼ぶ（POST /v1/operatorが併せてセッションを発行するため）", async () => {
    api.postV1Operator.mockResolvedValue({ status: 200, data: { configured: true, username: "admin" } });
    render(<SetupPage />);
    await fillAndSubmit("admin", "correct-password");
    expect(api.postV1Operator).toHaveBeenCalledWith({ username: "admin", password: "correct-password" });
    expect(auth.setAuthenticated).toHaveBeenCalledWith("admin");
  });

});
