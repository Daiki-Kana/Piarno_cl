# プロジェクト運用ルール（Piarno_cl）

## 変更後の自動プッシュ＆デプロイ

ソースコードや設定ファイルを変更した際は、動作確認（`npm run build`）を完了したあと、ユーザーの追加指示を待たずに以下を自動で実行すること（未追跡の一時フォルダ `Piarno_KBL_1D/` 等はコミットに含めない）。

1. **Git コミット＆プッシュ**
   - 変更したファイルをステージングして日本語メッセージでコミットし、現在のブランチ（`vertical_ver` 等）をリモートへ `git push` する。
2. **Cloudflare Pages（`vertical-v1`）へのデプロイ**
   - `vertical-v1` は Git 連携なしの Direct Upload 構成のため、`npm run build` 実行後に以下を実行して本番反映する：
     ```bash
     npx --no-install wrangler pages deploy dist --project-name=vertical-v1
     ```

