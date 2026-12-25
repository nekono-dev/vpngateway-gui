// 責務: 本リポジトリの GitHub ページへのリンク。ログイン画面と、経路の最初の画面にだけ置く。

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
