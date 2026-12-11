<p align="center">
  <img src="assets/brand/banner.svg" alt="Bonnie Browser" width="100%">
</p>

<p align="center">
  <a href="README.md">English</a> | <strong>Português (Brasil)</strong>
</p>

# Bonnie Browser

O Bonnie é um navegador de desktop para pessoas e para os agentes delas. É um navegador completo para o dia a dia no Windows, com uma barra de ferramentas unificada e compacta, e traz uma plataforma local de agentes dentro do mesmo aplicativo: uma API HTTP em `127.0.0.1:4780`, um gateway do DevTools Protocol, visualização ao vivo, gravações, identidades, tarefas e webhooks. A automação roda em sessões que nunca compartilham cookies, histórico ou senhas com a sua navegação pessoal. O projeto é de código aberto sob a Licença Apache 2.0.

<p align="center">
  <img src="docs/screenshots/tour.gif" alt="Um passeio rápido pelo Bonnie Browser: navegação, barra lateral, página inicial, ajustes, tema escuro e o painel de agentes" width="880">
</p>

## Capturas de tela

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/browser-light.png" alt="Janela do navegador, tema claro"><br><sub>Barra de ferramentas unificada e compacta, tema claro</sub></td>
    <td width="50%"><img src="docs/screenshots/browser-dark.png" alt="Janela do navegador, tema escuro"><br><sub>A mesma janela no tema escuro</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/start-page-light.png" alt="Página inicial, tema claro"><br><sub>Página inicial com favoritos, sites frequentes e o relatório de privacidade</sub></td>
    <td><img src="docs/screenshots/start-page-dark.png" alt="Página inicial, tema escuro"><br><sub>Página inicial, tema escuro</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/sidebar-light.png" alt="Barra lateral com abas"><br><sub>Barra lateral: abas, favoritos, lista de leitura, histórico e sessões de agentes</sub></td>
    <td><img src="docs/screenshots/agent-session-dark.png" alt="Uma sessão de agente em uma janela visível"><br><sub>Uma sessão de agente rodando em uma janela visível</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/separate-toolbar-light.png" alt="Layout com barra de abas separada"><br><sub>Layout opcional com a barra de abas separada</sub></td>
    <td><img src="docs/screenshots/agent-dashboard-dark.png" alt="Painel da plataforma de agentes"><br><sub>Painel da plataforma de agentes em <code>bonnie://dashboard</code></sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/settings-light.png" alt="Página de ajustes"><br><sub>Ajustes</sub></td>
    <td></td>
  </tr>
</table>

As imagens são feitas por um script, em um perfil descartável com dados fictícios. Veja [Compilar a partir do código-fonte](#compilar-a-partir-do-código-fonte).

A interface do aplicativo está em inglês. Os nomes de botões e menus citados aqui aparecem como estão na tela.

## Recursos

### Navegador do dia a dia

- Abas com fixação, silenciamento, duplicação, grupos de abas, visão geral das abas e "reabrir aba fechada". As abas abertas são restauradas na próxima inicialização.
- Campo de endereço com busca e sugestões do histórico, dos favoritos e das abas abertas. Mecanismos de busca: DuckDuckGo (padrão), Google, Bing, Brave Search e Startpage.
- Favoritos, barra de favoritos, lista de leitura, histórico, downloads e busca na página.
- Janelas privadas que mantêm tudo em memória e descartam os dados quando a janela fecha.
- Vários perfis. Cada perfil tem seu próprio histórico, favoritos, senhas, cookies e extensões, e abre em janelas próprias.
- Gerenciador de senhas com preenchimento automático. As senhas são cifradas com AES-256-GCM, e a chave é protegida pela sua conta do Windows.
- Bloqueio de anúncios e rastreadores com listas de filtros da comunidade, baixadas para o dispositivo, e um relatório de privacidade na página inicial.
- Navegação que tenta HTTPS primeiro, com uma página de aviso antes de carregar um site inseguro.
- Pedidos de permissão por site para câmera, microfone, localização, notificações e solicitações semelhantes, com decisões lembradas.
- Modo leitor, picture in picture, menu de compartilhamento, impressão, salvar como PDF e zoom da página.
- Abas inativas são suspensas depois de 30 minutos para liberar memória. Isso pode ser desligado.
- Extensões do Chrome, com suporte parcial às APIs. Pacotes da loja só são instalados depois que a assinatura é verificada. Veja [Limitações](docs/limitations.md).
- Importação de favoritos e histórico de perfis do Chrome e do Edge, de favoritos a partir de um arquivo HTML e de senhas a partir de um arquivo CSV.
- Atualizações pelos GitHub Releases: a versão instalada se atualiza sozinha, e a versão portátil avisa quando há uma versão nova e leva à página de download.
- Janelas pop-up que sempre mostram de onde vem o conteúdo, e downloads que recebem a marca de origem da internet do Windows, para que o SmartScreen e o Modo de Exibição Protegido do Office se apliquem.

### Aparência

- Barra de ferramentas unificada e compacta: as abas e o campo de endereço ficam na mesma linha. Um layout com a barra de abas separada está a um clique, em Settings.
- Temas claro e escuro, que podem seguir o sistema, e oito cores de destaque.
- Controles de janela à esquerda, como botões redondos (controles de janela no estilo do macOS), ou à direita, no estilo do Windows.
- Uma barra lateral com painéis de abas, favoritos, lista de leitura, histórico e sessões de agentes em execução.
- Uma página inicial com favoritos, sites mais visitados, relatório de privacidade, lista de leitura e quatro planos de fundo embutidos à escolha.
- Páginas internas em `bonnie://`: `newtab`, `settings`, `history`, `bookmarks`, `downloads`, `passwords`, `extensions`, `dashboard`, `diagnostics` e `about`.

### Plataforma de agentes

- API REST em `/v1`, ligada à interface de loopback e protegida por chave de API enviada em cabeçalho, escopos em todas as rotas, verificações de `Host` e `Origin` e limites de taxa.
- Sessões com dois drivers: `chromium-proc` inicia um processo isolado da família Chromium para cada sessão, e `electron-tab` mostra a sessão como uma aba visível em uma janela do Bonnie.
- Um gateway CDP, para que Playwright, Puppeteer e outros clientes do DevTools Protocol se conectem com uma única URL. Os navegadores das sessões são controlados por um pipe e não abrem porta de depuração.
- Uma página de visualização ao vivo que pode ser incorporada, somente leitura ou interativa, aberta com tokens de sessão de escopo limitado.
- Gravações: quadros de vídeo, o log do console e um HAR básico de cada sessão.
- Perfis de sessão salvos e identidades cujas credenciais ficam em um cofre cifrado. Agentes e tarefas digitam segredos por meio de marcadores `<secret>NOME</secret>` e nunca veem os valores.
- Tarefas: listas de passos versionadas, com agendamento por cron, além de um passo de agente de IA. O agente usa provedores de modelo que você configura com a sua própria chave.
- Webhooks assinados com o cabeçalho `Bonnie-Signature` e reenviados em caso de falha.
- Pareamento de acesso de agentes: um agente pede uma chave própria, e uma pessoa aprova o pedido digitando o código curto que o agente exibe.
- Desafios de verificação humana (CAPTCHAs) são detectados e entregues a uma pessoa. Nunca são resolvidos automaticamente.
- Quatro servidores MCP (`browser`, `platform`, `docs`, `site-actions`), um SDK TypeScript, um SDK Python e o cliente de linha de comando `bonnie`.
- Modo servidor: a mesma plataforma em um único contêiner, sem o aplicativo de desktop.

A compatibilidade com a API de referência é medida em três níveis pelas ferramentas de contrato. Das 140 rotas de referência, 140 estão registradas, 137 estão implementadas (3 respondem `501`, com o motivo indicado) e 73 estão validadas por esquema, com as bibliotecas cliente de referência executadas contra uma plataforma local. O significado dos níveis está em [docs/api.md](docs/api.md#the-three-levels-of-the-matrix), e a lista está em [docs/api/compatibility.md](docs/api/compatibility.md).

## Instalação

O Bonnie 1.0.1 é compilado para Windows 11 x64.

1. Abra a [página de releases](https://github.com/brunosiqp/bonnie-browser/releases) e baixe um destes arquivos:
   - `Bonnie-Setup-1.0.1-x64.exe`: o instalador. Instala para o usuário atual, não exige direitos de administrador e se atualiza sozinho.
   - `Bonnie-Portable-1.0.1-x64.exe`: uma versão portátil, que roda sem instalar. Ela não se atualiza sozinha: avisa quando há uma versão nova e leva à página de download.
2. Confira o download com o `SHA256SUMS.txt` do mesmo release:

   ```powershell
   Get-FileHash .\Bonnie-Setup-1.0.1-x64.exe -Algorithm SHA256
   ```

   O hash precisa ser igual à linha daquele arquivo no `SHA256SUMS.txt`.
3. Execute o arquivo.

**O instalador não tem assinatura de código.** O Windows SmartScreen vai mostrar um aviso como "O Windows protegeu o computador". Se o hash conferir, escolha "Mais informações" e depois "Executar assim mesmo". Um instalador assinado está no [roteiro](docs/roadmap.md).

O Bonnie inicia em cerca de 0,56 s na máquina de teste, mais devagar que o Microsoft Edge e o Google Chrome na mesma máquina, e usa mais memória que os dois com 30 abas abertas. Os números e o método estão em [docs/performance.md](docs/performance.md).

### Definir o Bonnie como navegador padrão

Abra Settings (`Ctrl+,`) e, em General, pressione **Make Default…**. O Windows não permite que um aplicativo se defina como navegador padrão, então o botão abre a página de aplicativos padrão do Windows com o Bonnie selecionado. Confirme a mudança ali.

### Importar de outros navegadores

- **Favoritos e histórico do Chrome ou do Edge:** em Settings, a seção Import lista os perfis encontrados no dispositivo. "Import Bookmarks and History" lê o arquivo de favoritos e uma cópia privada do banco de dados do histórico.
- **Favoritos de qualquer navegador:** exporte-os para um arquivo HTML no outro navegador e depois use "Import HTML…" em `bonnie://bookmarks`.
- **Senhas:** exporte-as para um arquivo CSV no outro navegador e depois use "Import CSV…" em `bonnie://passwords`. O Bonnie nunca lê o armazenamento de senhas de outro navegador. Apague o arquivo CSV em seguida, porque ele guarda as senhas em texto claro.

Há mais detalhes em [docs/getting-started.md](docs/getting-started.md). A documentação em `docs/` está em inglês.

## Início rápido da plataforma de agentes

A plataforma inicia junto com o navegador e escuta em `http://127.0.0.1:4780`. Se a porta estiver ocupada, uma porta livre é usada, e o painel mostra o endereço.

1. Abra `bonnie://dashboard` (menu, "Agent Dashboard").
2. Na aba **Connect**, copie a chave de API.
3. Crie uma sessão:

   ```sh
   curl -X POST http://127.0.0.1:4780/v1/sessions \
     -H "bonnie-api-key: $BONNIE_API_KEY" \
     -H "content-type: application/json" \
     -d "{}"
   ```

   No Windows PowerShell, chame `curl.exe` e coloque a chave em `$env:BONNIE_API_KEY`.

   A resposta traz o `id` da sessão, uma `cdp_url` para clientes do DevTools Protocol e uma `live_view_url` para assistir à sessão. As duas URLs carregam tokens de sessão, não a chave de API.
4. Encerre a sessão com `DELETE /v1/sessions/<id>`.

Para obter uma aba visível na janela do Bonnie, em vez de um processo de navegador isolado, envie `{"browser": {"driver": "electron-tab"}}`.

### TypeScript

```ts
import { Bonnie } from '@bonnie/sdk';
import { chromium } from 'playwright-core';

const bonnie = new Bonnie({ apiKey: process.env.BONNIE_API_KEY });
const session = await bonnie.sessions.create({ browser: { headless: { active: true } } });

const browser = await chromium.connectOverCDP(session.cdp_url);
const page = browser.contexts()[0].pages()[0];
await page.goto('https://example.com');
console.log(await page.title());

await browser.close();
await bonnie.sessions.delete(session.id);
```

### Python

```python
from bonnie import Bonnie

bonnie = Bonnie()  # lê BONNIE_API_KEY
session = bonnie.sessions.create(browser={"headless": {"active": True}})
print(session["cdp_url"], session["live_view_url"])
bonnie.sessions.delete(session["id"])
```

Os dois SDKs ficam neste repositório e não são publicados em um registro de pacotes na versão 1. Veja [docs/sdk.md](docs/sdk.md).

### Configuração de cliente MCP

O aplicativo instalado inclui o cliente de linha de comando. Aponte um cliente MCP para ele:

```json
{
  "mcpServers": {
    "bonnie-browser": {
      "command": "<install dir>\\resources\\cli\\bonnie.cmd",
      "args": ["mcp", "browser"],
      "env": {
        "BONNIE_API_URL": "http://127.0.0.1:4780",
        "BONNIE_API_KEY": "<your key>"
      }
    }
  }
}
```

A aba Connect do painel mostra este bloco com o caminho real da sua instalação. Os outros três servidores iniciam com `["mcp", "platform"]`, `["mcp", "docs"]` e `["mcp", "site-actions"]`. Veja [docs/mcp.md](docs/mcp.md).

### Modo servidor

A plataforma também roda sem o aplicativo de desktop, em um contêiner, com sessões headless:

```sh
cd deploy
cp .env.example .env
docker compose up -d --build
```

Configurações, exposição e limites estão em [deploy/README.md](deploy/README.md).

## Arquitetura

```mermaid
flowchart LR
  person["Pessoa"]
  clients["Clientes de automação: SDKs, CLI, servidores MCP, Playwright, Puppeteer"]

  subgraph app["Aplicativo de desktop Bonnie"]
    ui["Interface do navegador: abas, barra de ferramentas, páginas internas"]
    profile["Perfil pessoal: histórico, favoritos, cofre cifrado"]
    subgraph platform["Plataforma de agentes"]
      api["API REST em 127.0.0.1:4780"]
      gateway["Gateway CDP"]
      live["Visualização ao vivo"]
      engine["Motor de sessões"]
      store["Banco de dados e cofre da plataforma"]
    end
  end

  proc["Processo Chromium isolado: driver chromium-proc"]
  tab["Aba de agente visível: driver electron-tab"]

  person --> ui
  ui --> profile
  ui -- "painel" --> api
  clients -- "HTTP e chave de API" --> api
  clients -- "WebSocket" --> gateway
  clients -- "token de sessão" --> live
  api --> engine
  gateway --> engine
  live --> engine
  engine --> store
  engine --> proc
  engine --> tab
```

O aplicativo de desktop é um único aplicativo Electron. A plataforma de agentes é uma biblioteca (`packages/platform`) sem dependência do Electron, e por isso o mesmo código roda no modo servidor. A navegação pessoal e as sessões de agentes não compartilham partição de armazenamento, diretório de dados de usuário nem ponto de depuração. A descrição completa está em [docs/architecture.md](docs/architecture.md), e as decisões por trás dela estão em [docs/adr/](docs/adr/).

## Compilar a partir do código-fonte

Requisitos: Node.js 24 ou mais recente (o desenvolvimento acontece na versão 26), pnpm 12 (`corepack enable` usa a versão fixada) e Windows 10 ou 11 para o aplicativo de desktop.

```sh
pnpm install
pnpm -r build
pnpm dev
```

As compilações de desenvolvimento guardam os dados em um diretório separado e não mexem em uma cópia instalada.

Testes:

```sh
pnpm -r typecheck
pnpm -r test
pnpm --filter @bonnie/e2e e2e
```

As capturas de tela e a animação deste README são reproduzíveis. Compile primeiro e depois rode:

```sh
node tools/capture/screens.mjs
node tools/capture/demo-gif.mjs
```

Os artefatos de release (instalador, versão portátil, manifesto de atualização, SBOM e `SHA256SUMS.txt`) são gravados em `release/` por:

```sh
node tools/release/build-release.mjs
```

O [CONTRIBUTING.md](CONTRIBUTING.md) cobre a estrutura do repositório, o estilo de código, os commits e os pull requests.

## Documentação

| Documento | Conteúdo |
|---|---|
| [docs/getting-started.md](docs/getting-started.md) | Instalação, navegador padrão, importação, perfis, atalhos de teclado |
| [docs/agent-platform.md](docs/agent-platform.md) | Sessões, drivers, gateway, visualização ao vivo, gravações, identidades, tarefas, webhooks |
| [docs/api.md](docs/api.md) | Autenticação, escopos, erros, limites de taxa, os três níveis de compatibilidade |
| [docs/api/openapi.json](docs/api/openapi.json) | Descrição OpenAPI de todas as rotas |
| [docs/api/compatibility.md](docs/api/compatibility.md) | Matriz de compatibilidade: registrada, implementada e validada por esquema |
| [docs/sdk.md](docs/sdk.md) | SDKs TypeScript e Python |
| [docs/mcp.md](docs/mcp.md) | Os quatro servidores MCP e suas ferramentas |
| [docs/cli.md](docs/cli.md) | O comando `bonnie` |
| [deploy/README.md](deploy/README.md) | Modo servidor com Docker Compose |
| [docs/architecture.md](docs/architecture.md) | Como as partes se encaixam |
| [docs/security.md](docs/security.md) | Checklist de segurança do Electron, proteções da API local, limites conhecidos |
| [docs/performance.md](docs/performance.md) | Tempo de início, memória e CPU em repouso ao lado do Edge e do Chrome |
| [docs/ops/chromium-patches.md](docs/ops/chromium-patches.md) | Roteiro operacional para correções de segurança do Chromium e do Electron |
| [docs/adr/](docs/adr/) | Registros de decisões de arquitetura |
| [docs/limitations.md](docs/limitations.md) | Limitações conhecidas da versão 1 |
| [docs/roadmap.md](docs/roadmap.md) | O plano para as próximas versões |
| [examples/](examples/README.md) | Exemplos em TypeScript, Python e MCP |
| [CHANGELOG.md](CHANGELOG.md) | Notas de versão |

## Limitações

A versão 1 tem lacunas conhecidas. As principais: o instalador não tem assinatura de código; vídeo protegido por DRM não toca; o suporte a passkeys é parcial; o suporte a extensões é parcial; o modo servidor é um único contêiner; não há compilações para macOS e Linux. Leia [docs/limitations.md](docs/limitations.md) antes de depender do Bonnie para algo importante.

## Segurança

A chave de API dá controle das sessões de agentes, então trate-a como uma senha. Ela é aceita somente em cabeçalhos da requisição, e chaves com escopos mais restritos vêm do pareamento de acesso de agentes. O [docs/security.md](docs/security.md) descreve o reforço de segurança: o checklist de segurança do Electron item por item, as proteções da API local e os limites conhecidos. O modelo de ameaças e a forma de relatar uma vulnerabilidade em particular estão em [SECURITY.md](SECURITY.md). Nenhuma auditoria de segurança independente foi feita.

## Licença

O Bonnie Browser é licenciado sob a [Licença Apache 2.0](LICENSE). Os avisos das dependências incluídas estão em [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). O ícone e o banner são trabalho original, lançado junto com o projeto.
