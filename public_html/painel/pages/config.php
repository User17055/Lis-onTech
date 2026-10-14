<?php
declare(strict_types=1);

require_once __DIR__ . '/../../config.php';
require_once __DIR__ . '/../../includes/auth.php';
require_once __DIR__ . '/../../db.php';
require_once __DIR__ . '/../../includes/simplesvet_sales.php';

if (!authIsLoggedIn()) { http_response_code(403); exit('Sem login'); }

svSalesEnsureTables($pdo);
$notice = '';
$error = false;

if ($_SERVER['REQUEST_METHOD'] === 'POST' && isset($_POST['save_sales_account'])) {
    if (!authCsrfValid((string)($_POST['csrf'] ?? ''))) {
        $notice = 'Sessao expirada. Atualize a pagina e tente novamente.';
        $error = true;
    } else {
        try {
            $username = mb_substr(trim((string)($_POST['sales_username'] ?? '')), 0, 220);
            $password = (string)($_POST['sales_password'] ?? '');
            $unitName = mb_substr(trim((string)($_POST['sales_unit_name'] ?? '')), 0, 180);
            svSalesSaveSettings($pdo, $cfg, $username, $password, $unitName);
            $notice = 'Acesso da conta Bot Chico salvo com seguranca. A senha nao sera exibida novamente.';
        } catch (Throwable $e) {
            $notice = $e->getMessage();
            $error = true;
        }
    }
}

if ($_SERVER['REQUEST_METHOD'] === 'POST' && isset($_POST['save_grooming_queues'])) {
    if (!authCsrfValid((string)($_POST['csrf'] ?? ''))) {
        $notice = 'Sessao expirada. Atualize a pagina e tente novamente.';
        $error = true;
    } else {
        try {
            $enabledKeys = is_array($_POST['grooming_queue_enabled'] ?? null) ? $_POST['grooming_queue_enabled'] : [];
            svSalesSaveGroomingQueueChoices($pdo, $enabledKeys);
            $notice = 'Escolhas das filas salvas. O agente usara esta configuracao na proxima execucao.';
        } catch (Throwable $e) {
            $notice = 'Nao foi possivel salvar as filas: ' . $e->getMessage();
            $error = true;
        }
    }
}

$settings = svSalesGetSettings($pdo, $cfg);
$username = (string)$settings['username'];
$unitName = (string)$settings['unit_name'];
$groomingQueues = svSalesGroomingQueues($pdo);
$maskedUser = $username === '' ? '' : preg_replace('/(^.).*(@.*$)/', '$1***$2', $username);
if ($maskedUser === $username && mb_strlen($username) > 3) {
    $maskedUser = mb_substr($username, 0, 2) . str_repeat('*', max(3, mb_strlen($username) - 2));
}

function cfgPageH($value): string { return htmlspecialchars((string)$value, ENT_QUOTES, 'UTF-8'); }
?>
<section class="svcfg-page">
<style>
.svcfg-page{font-family:'Nunito',sans-serif;color:#172033;max-width:880px;margin:0 auto;padding:4px 24px 45px}.svcfg-head{margin-bottom:22px}.svcfg-head h1{font-size:28px;margin:0 0 6px}.svcfg-head p{margin:0;color:#68758b}.svcfg-card{background:#fff;border:1px solid #e4ebf3;border-radius:18px;padding:24px;box-shadow:0 6px 22px rgba(28,48,78,.06);margin-bottom:18px}.svcfg-title{display:flex;align-items:center;justify-content:space-between;gap:15px;margin-bottom:20px}.svcfg-title h2{font-size:19px;margin:0}.svcfg-badge{padding:6px 10px;border-radius:999px;background:#fef3c7;color:#8a5b00;font-size:11px;font-weight:900}.svcfg-badge.ok{background:#d1fae5;color:#06603f}.svcfg-grid{display:grid;grid-template-columns:1fr 1fr;gap:16px}.svcfg-field{display:grid;gap:7px}.svcfg-field.full{grid-column:1/-1}.svcfg-field label{font-size:12px;font-weight:900;color:#475467}.svcfg-field input{height:45px;border:1px solid #d8e1ec;border-radius:10px;padding:0 13px;font:inherit;box-sizing:border-box}.svcfg-help{font-size:11px;color:#7b8799}.svcfg-actions{display:flex;align-items:center;justify-content:space-between;gap:15px;margin-top:22px}.svcfg-actions button{border:0;border-radius:10px;padding:12px 17px;background:#138a5b;color:#fff;font:inherit;font-weight:900;cursor:pointer}.svcfg-alert{margin-bottom:16px;padding:12px 15px;border-radius:11px;background:#e8f8ef;color:#087f3f;font-weight:800}.svcfg-alert.error{background:#fee2e2;color:#991b1b}.svcfg-warning{margin-top:18px;padding:14px;border-radius:11px;background:#f8fafc;color:#596579;font-size:12px;line-height:1.55}.svcfg-warning strong{color:#172033}.svcfg-queue{display:grid;grid-template-columns:1fr auto;gap:14px;align-items:center;padding:14px 0;border-top:1px solid #edf1f6}.svcfg-queue:first-child{border-top:0}.svcfg-qname{font-weight:900}.svcfg-qmeta{font-size:11px;color:#7b8799;margin-top:3px}.svcfg-switch{display:flex;align-items:center;gap:8px;font-size:12px;font-weight:900;color:#475467}.svcfg-switch input{width:20px;height:20px;accent-color:#138a5b}@media(max-width:700px){.svcfg-page{padding-left:10px;padding-right:10px}.svcfg-grid{grid-template-columns:1fr}.svcfg-field.full{grid-column:auto}.svcfg-actions{align-items:flex-start;flex-direction:column}}
</style>
<div class="svcfg-head"><h1>Configuracoes</h1><p>Credenciais da conta Bot Chico usada pelas automacoes do SimplesVet.</p></div>
<?php if ($notice !== ''): ?><div class="svcfg-alert <?=$error ? 'error' : ''?>"><?=cfgPageH($notice)?></div><?php endif; ?>
<div class="svcfg-card">
  <div class="svcfg-title"><h2>Conta Bot Chico</h2><span class="svcfg-badge <?=$settings['configured'] ? 'ok' : ''?>"><?=$settings['configured'] ? 'Acesso preenchido' : 'Aguardando acesso'?></span></div>
  <form method="post" autocomplete="off">
    <input type="hidden" name="csrf" value="<?=cfgPageH(authCsrfToken())?>">
    <div class="svcfg-grid">
      <div class="svcfg-field full"><label for="sales_username">Login do SimplesVet</label><input id="sales_username" name="sales_username" type="text" value="<?=cfgPageH($username)?>" autocomplete="off" required placeholder="E-mail ou usuario da conta Bot Chico"></div>
      <div class="svcfg-field"><label for="sales_password">Senha</label><input id="sales_password" name="sales_password" type="password" autocomplete="new-password" placeholder="<?=$settings['configured'] ? 'Deixe vazio para manter a senha atual' : 'Digite a senha'?>" <?=$settings['configured'] ? '' : 'required'?>><span class="svcfg-help">A senha e criptografada antes de ser salva.</span></div>
      <div class="svcfg-field"><label for="sales_unit_name">Unidade no SimplesVet</label><input id="sales_unit_name" name="sales_unit_name" type="text" value="<?=cfgPageH($unitName)?>" placeholder="Nome exato da unidade"><span class="svcfg-help">Use o mesmo nome mostrado depois do login.</span></div>
    </div>
    <div class="svcfg-actions"><span class="svcfg-help"><?=$settings['configured'] ? 'Conta atual: ' . cfgPageH($maskedUser) : 'Nenhuma conta cadastrada.'?></span><button name="save_sales_account" value="1"><i class="fa-solid fa-lock"></i> Salvar acesso</button></div>
  </form>
  <div class="svcfg-warning"><strong>Importante:</strong> pagamentos e O.S. de Banho e Tosa compartilham esta conta, mas nunca ao mesmo tempo. As baixas terminam a fila existente antes da rotina das 05:00 e retomam automaticamente quando ela devolver OK.</div>
</div>
<div class="svcfg-card">
  <div class="svcfg-title"><h2>Filas da O.S. Banho e Tosa</h2><span class="svcfg-badge <?=count($groomingQueues) ? 'ok' : ''?>"><?=count($groomingQueues)?> identificadas</span></div>
  <?php if (!$groomingQueues): ?>
    <div class="svcfg-warning"><strong>Aguardando o agente:</strong> as filas aparecerao aqui assim que o aplicativo abrir a agenda do SimplesVet pela primeira vez.</div>
  <?php else: ?>
    <form method="post">
      <input type="hidden" name="csrf" value="<?=cfgPageH(authCsrfToken())?>">
      <div>
      <?php foreach ($groomingQueues as $queue): ?>
        <label class="svcfg-queue">
          <span><span class="svcfg-qname"><?=cfgPageH($queue['queue_name'])?></span><span class="svcfg-qmeta">Area: <?=cfgPageH($queue['area_name'] ?: 'Sem area')?> &middot; vista em <?=cfgPageH($queue['last_seen_at'])?></span></span>
          <span class="svcfg-switch"><input type="checkbox" name="grooming_queue_enabled[]" value="<?=cfgPageH($queue['queue_key'])?>" <?=$queue['enabled'] ? 'checked' : ''?>> Entra</span>
        </label>
      <?php endforeach; ?>
      </div>
      <div class="svcfg-actions"><span class="svcfg-help">Marcada = o agente processa. Desmarcada = o agente ignora.</span><button name="save_grooming_queues" value="1"><i class="fa-solid fa-check"></i> Salvar filas</button></div>
    </form>
  <?php endif; ?>
</div>
</section>
