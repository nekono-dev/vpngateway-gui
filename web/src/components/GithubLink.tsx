// 責務: 本リポジトリの GitHub ページへのリンク。ログイン画面と、設定の「メンテナンス」にだけ置く。

import { GithubIcon } from "./icons/GithubIcon";

export function GithubLink() {
  return (
    <p className="github-link">
      <a href="https://github.com/nekono-dev/vpngateway-gui" target="_blank" rel="noreferrer">
        <GithubIcon />
        GitHub
      </a>
    </p>
  );
}
