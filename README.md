# Lis-onTech

Core privado do Lis'on ERP para automacao de cobrancas e mensagens via WhatsApp. Stack principal: PHP, MySQL e JavaScript.

## Estrutura

- `public_html/`: endpoints publicos, webhook e redirecionamento para o painel.
- `public_html/includes/`: configuracao, conexao com banco e helpers internos.
- `public_html/painel/`: roteador, paginas e APIs do painel administrativo.
- `public_html/assets/`: logos e imagens usados pelo painel.
- `public_html/storage/logs/`: logs gerados em runtime, ignorados pelo Git.
- `secure/`: configuracao local sensivel fora do versionamento.

## Configuracao local

Copie `secure/config.env.example` para `secure/config.env` no ambiente real e preencha os valores. Nunca versione `secure/config.env` ou logs.

## Paginas juridicas publicas

- `/termos-de-uso.php`
- `/politica-de-privacidade.php`
- `/exclusao-de-dados.php`

Defina `LEGAL_CONTROLLER_NAME` e, de preferencia, um e-mail monitorado em `LEGAL_CONTACT_EMAIL` no `secure/config.env` do ambiente real.

## Recobranca automatica

A recobranca automatica roda pelo endpoint:

```text
/painel/api/cron_recobranca.php?token=SEU_CRON_TOKEN
```

Configure no `secure/config.env`:

```env
CRON_TOKEN=um_token_grande_e_secreto
RECOBRANCA_FIRST_DELAY_DAYS=7
RECOBRANCA_INTERVAL_DAYS=7
RECOBRANCA_MAX_OVERDUE=12
```

Com isso, uma fatura entra na fila quando chega a 7 dias de atraso. Depois de enviada, a proxima recobranca fica agendada para 7 dias depois, enquanto a fatura continuar aberta e nao bloqueada.

Exemplo de cron em servidor Linux/cPanel, rodando a cada hora:

```cron
0 * * * * curl -fsS "https://seu-dominio.com/painel/api/cron_recobranca.php?token=SEU_CRON_TOKEN" >/dev/null 2>&1
```

Para testar sem enviar WhatsApp:

```text
https://seu-dominio.com/painel/api/cron_recobranca.php?token=SEU_CRON_TOKEN&dry_run=1&limit=5
```

## Marcacao automatica no SimplesVet

O processo e independente do site: roda na VPS, consulta diretamente na Vindi
e guarda o estado em um banco SQLite privado na propria VPS. Ele identifica
clientes com pelo menos uma fatura pendente
vencida ha 30 dias ou mais. Ele enfileira a inclusao da marcacao
`CONSULTAR GERENCIA`. A remocao so e enfileirada quando nao resta nenhuma
fatura nessa condicao e apenas para marcacoes que o proprio processo confirmou.

O CPF nao e salvo no SQLite: o worker o consulta na Vindi no momento de
pesquisar o responsavel no SimplesVet.

Na VPS, instale o worker uma vez:

```bash
cd /opt/lisontech-simplesvet/rpa
# Requer Node.js 20 ou superior
npm install
npm run install-browser
chmod +x ../scripts/simplesvet_daily.sh
```

Preencha as variaveis `SIMPLESVET_*` de `secure/config.env`, principalmente
`SIMPLESVET_USER`, `SIMPLESVET_PASSWORD`, a URL de pesquisa de responsaveis e
os seletores da tela. `SIMPLESVET_REPORT_URL` pode apontar para vendas, mas nao
e usada nesta automacao. Depois teste manualmente:

```bash
/opt/lisontech-simplesvet/scripts/simplesvet_daily.sh
```

Para verificar pagamentos e atualizar as marcacoes 12 vezes por dia, use `crontab -e`:

```cron
CRON_TZ=America/Sao_Paulo
0 */2 * * * /usr/bin/flock -n /tmp/lisontech-simplesvet.lock /opt/lisontech-simplesvet/scripts/simplesvet_daily.sh >> /var/log/lisontech-simplesvet.log 2>&1
```

Os caminhos devem ser ajustados ao diretorio real da aplicacao na VPS.

Como alternativa, o instalador abaixo detecta o caminho atual e adiciona ou
atualiza o bloco do cron sem duplica-lo:

```bash
chmod +x /opt/lisontech-simplesvet/scripts/install_simplesvet_cron.sh
/opt/lisontech-simplesvet/scripts/install_simplesvet_cron.sh
```

## Vendas pagas da Vindi no SimplesVet

Ao receber o webhook `bill_paid`, o Lis-onTech cria uma tarefa unica por fatura.
O worker `rpa/simplesvet-sales-worker.js` consulta essa fila, localiza o cliente
no SimplesVet pelo CPF da Vindi, cria a venda com os itens da fatura e registra
o recebimento. O andamento fica disponivel em **Realizados > Baixas SV**.

Para recuperar pagamentos feitos antes da ativacao do webhook, use
**Conciliacao de planos > Importar pagos de hoje**. A consulta considera o dia
de Sao Paulo e pode ser repetida: `bill_id` e unico, portanto uma fatura que ja
entrou pelo webhook nao gera uma segunda tarefa.

Antes de ativar, configure os campos `SIMPLESVET_SALE_*` do
`secure/config.env`, principalmente a URL do PDV, seletores de cliente/produto,
forma de recebimento, caixa e confirmacao de sucesso. Valide primeiro com
`SIMPLESVET_HEADLESS=0` e depois habilite:

```env
SIMPLESVET_SALES_ENABLED=1
```

Cadastre a conta Bot Chico em **Configuracoes > Conta Bot Chico**. Usuario e
senha ficam criptografados e separados da conta usada pelo sincronizador de
marcacoes. O worker de vendas e a rotina de O.S. compartilham esse acesso por
meio do coordenador, sem abrir duas sessoes ao mesmo tempo.

Cada venda recebe obrigatoriamente a observacao `VINDI #<bill_id>`. Antes de
salvar, o worker compara o total montado no SimplesVet com o total dos itens
vinculados da Vindi. Logo depois que o SimplesVet cria o codigo da venda, o
worker grava um checkpoint no Lis-onTech. Se houver queda antes da baixa, a
tarefa fica em **Venda criada / baixa pendente**. Na rodada seguinte, o worker
abre **Localizar venda** no PDV, pesquisa pelo codigo salvo e retoma somente o
recebimento, evitando uma segunda venda. A tela tambem oferece **Tentar baixa**
para antecipar essa retomada. Os seletores `SIMPLESVET_SALE_LOOKUP_*` sao
opcionais e servem para contas cuja interface nao seja reconhecida pelos textos
e campos padrao.

Teste manualmente com `npm run sales` na pasta `rpa`. O instalador do cron
executa o worker a cada cinco minutos. Falhas anteriores a confirmacao entram
em nova tentativa. Depois que o codigo da venda foi salvo, as novas tentativas
localizam essa venda e repetem apenas a baixa. Se o codigo ainda for incerto, a
tarefa vai para revisao manual para impedir duplicidade.

Pagamentos simultaneos sao gravados individualmente na fila. O worker reserva
e finaliza uma unica venda por vez, em ordem de pagamento, e o `flock` do cron
impede duas instancias de operarem o PDV ao mesmo tempo. As proximas tarefas
permanecem aguardando sem bloquear o webhook da Vindi.

Na pagina **Conciliacao de planos**, cada produto da Vindi deve ser vinculado
ao codigo correspondente no SimplesVet ou marcado como **Nao usar**. Produtos
novos ficam pendentes e seguram o pagamento na fila ate que sejam classificados.
Quando uma fatura mistura itens vinculados e ignorados, somente os vinculados e
seus valores entram na venda. O worker usa um caixa que ja esteja aberto e envia
a tarefa para revisao manual se nao encontrar nenhum, sem tentar abrir um caixa
por conta propria.

## O.S. de Banho e Tosa

A rotina `rpa/simplesvet-grooming-os.js` roda no computador Windows conectado a
impressora. As 05:00 ela solicita uso exclusivo da mesma conta Bot Chico usada
nas baixas. O caixa nao e interrompido: ele conclui a venda em andamento e todos
os pagamentos que ja estavam na fila no momento da solicitacao. Pagamentos que
chegarem depois do ponto de corte continuam sendo gravados, mas aguardam.

Quando a fila anterior ao corte estiver vazia, a rotina percorre a agenda do
dia, gera as O.S., grava o nome do profissional no PDF e imprime. Somente depois
de finalizar com `OK` ela libera a conta; o worker do caixa retoma e processa o
acumulado em ordem. Se o computador cair, a reserva expira automaticamente para
nao manter o caixa bloqueado.

Para uma instalacao sem comandos, extraia o pacote no computador da loja e abra
`INICIAR_INSTALACAO.vbs`. A janela permite escolher a impressora, instalar as
dependencias, ativar o horario das 05:00 e imprimir uma pagina de teste.

Configure os campos `SIMPLESVET_GROOMING_*` em `secure/config.env`, instale o
SumatraPDF para impressao silenciosa (recomendado), teste com
`npm run grooming-os` dentro de `rpa` e depois instale o agendamento diario:

```powershell
cd .\rpa
npm install
cd ..
```

No computador da loja, liste as impressoras instaladas e configure a ponte de
impressao. Sem `-PrinterName`, a configuracao usa a impressora padrao do Windows:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\list_printers.ps1
powershell -ExecutionPolicy Bypass -File .\scripts\configure_grooming_printer.ps1
```

Para imprimir um PDF de teste durante a configuracao:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\configure_grooming_printer.ps1 `
  -PrinterName "NOME EXATO DA IMPRESSORA" `
  -TestPdfPath "C:\caminho\teste.pdf"
```

O configurador valida a impressora, encontra o SumatraPDF, grava a configuracao
local e habilita o envio silencioso. O worker so registra uma O.S. como impressa
depois que o visualizador aceita o trabalho de impressao.

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install_grooming_task.ps1
```

Em uma instalacao nova, o processo inteiro pode ser executado de uma vez:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install_grooming_agent.ps1 `
  -PrinterName "NOME EXATO DA IMPRESSORA"
```

Os PDFs e estados diarios sao eliminados apos 48 horas. Um atendimento que
chegue a uma etapa incerta de impressao e marcado para revisao manual em vez de
ser reimpresso automaticamente.
