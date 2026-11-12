# Enviar a primeira versão para o GitHub

Crie um repositório **privado e vazio** na conta `NeonFX`, com o nome `deepcore-creator-studio`. Não marque as opções de criar README, `.gitignore` nem licença; estes arquivos já estão neste projeto.

No terminal aberto nesta pasta:

```powershell
git init -b main
git add .
git commit -m "feat: iniciar DeepCore Creator Studio local"
git remote add origin https://github.com/NeonFX/deepcore-creator-studio.git
git push -u origin main
```

Se você pedir ao ChatGPT para enviar os arquivos pelo conector depois de criar o repositório, não precisa executar os comandos acima: basta fornecer o link do repositório e verificar que o acesso GitHub inclui o novo projeto.

**Atenção:** arquivos e pastas em `workspace/` foram excluídos do Git intencionalmente. Verifique sempre `git status` antes do push.
