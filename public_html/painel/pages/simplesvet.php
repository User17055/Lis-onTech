<?php
declare(strict_types=1);

require_once __DIR__ . '/../../config.php';
require_once __DIR__ . '/../../includes/auth.php';
require_once __DIR__ . '/../../db.php';
require_once __DIR__ . '/../../includes/simplesvet_sales.php';

if (!authIsLoggedIn()) { http_response_code(403); exit('Sem login'); }
svSalesEnsureTables($pdo);

function svh($value): string { return htmlspecialchars((string)$value, ENT_QUOTES, 'UTF-8'); }

function svFriendlyError(string $error): string
{
    if (stripos($error, 'CPF ausente ou invalido') !== false) return 'CPF ausente ou inválido na Vindi.';
    if (stripos($error, "locator('tr.linhaRegistro')") !== false) return 'Cliente não encontrado no SimplesVet pelo CPF informado.';
    if (stripos($error, 'login') !== false || stripos($error, 'session') !== false) return 'Não foi possível entrar no SimplesVet. O sistema tentará novamente.';
    if (stripos($error, 'Timeout') !== false) return 'O SimplesVet demorou para responder. O sistema tentará novamente.';
    return 'Não foi possível concluir esta alteração. O sistema tentará novamente.';
}

$tableExists = false;
$summary = ['total' => 0, 'synced' => 0, 'pending' => 0, 'retry' => 0, 'manual_review' => 0];
$actions = ['ADD' => 0, 'REMOVE' => 0, 'VERIFIED' => 0];
$errors = [];
$successes = [];
$dailyStats = [];
$lastReport = null;
$printSummary = ['printed_today' => 0, 'pending' => 0, 'printing' => 0, 'retry' => 0, 'manual_review' => 0];
$printJobs = [];
$printAgent = null;
try {
    $check = $pdo->query("SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='simplesvet_sync_status'");
    $tableExists = (int)$check->fetchColumn() > 0;
    if ($tableExists) {
        foreach ($pdo->query('SELECT status, COUNT(*) total FROM simplesvet_sync_status GROUP BY status')->fetchAll(PDO::FETCH_ASSOC) as $row) {
            $status = (string)$row['status'];
            $total = (int)$row['total'];
            $summary['total'] += $total;
            if (array_key_exists($status, $summary)) $summary[$status] = $total;
        }
        $historyCheck = $pdo->query("SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='simplesvet_sync_history'");
        $historyExists = (int)$historyCheck->fetchColumn() > 0;
        if ($historyExists) {
            foreach ($pdo->query("SELECT action, COUNT(*) total FROM simplesvet_sync_history WHERE DATE(occurred_at)=CURDATE() GROUP BY action")->fetchAll(PDO::FETCH_ASSOC) as $row) {
                $action = (string)$row['action'];
                if (array_key_exists($action, $actions)) $actions[$action] = (int)$row['total'];
            }
            $successes = $pdo->query("
                SELECT h.customer_id, h.customer_name, h.action AS last_action,
                       h.occurred_at AS event_at,
                       CASE WHEN h.action='VERIFIED' THEN COALESCE(
                           (SELECT MIN(a.occurred_at)
                              FROM simplesvet_sync_history a
                             WHERE a.customer_id=h.customer_id
                               AND a.action='ADD'
                               AND a.occurred_at<=h.occurred_at),
                           h.occurred_at
                       ) ELSE h.occurred_at END AS synced_at,
                       CASE WHEN NOT EXISTS (
                           SELECT 1 FROM simplesvet_sync_history newer
                            WHERE newer.customer_id=h.customer_id
                              AND (newer.occurred_at>h.occurred_at
                                   OR (newer.occurred_at=h.occurred_at AND newer.id>h.id))
                       ) THEN 1 ELSE 0 END AS is_latest
                  FROM simplesvet_sync_history h
                 WHERE h.action IN ('ADD', 'REMOVE', 'VERIFIED')
                 ORDER BY h.occurred_at DESC, h.id DESC
                 LIMIT 2000
            ")->fetchAll(PDO::FETCH_ASSOC) ?: [];
            $dailyStats = $pdo->query("
                SELECT DATE(occurred_at) stat_date,
                       COUNT(*) success_count,
                       SUM(action='ADD') add_count,
                       SUM(action='REMOVE') remove_count,
                       SUM(action='VERIFIED') verified_count
                  FROM simplesvet_sync_history
                 WHERE occurred_at >= DATE_SUB(CURDATE(), INTERVAL 13 DAY)
                 GROUP BY DATE(occurred_at)
                 ORDER BY stat_date DESC
            ")->fetchAll(PDO::FETCH_ASSOC) ?: [];
        } else {
            foreach ($pdo->query("SELECT last_action, COUNT(*) total FROM simplesvet_sync_status WHERE status='synced' AND DATE(synced_at)=CURDATE() GROUP BY last_action")->fetchAll(PDO::FETCH_ASSOC) as $row) {
                $action = (string)$row['last_action'];
                if (array_key_exists($action, $actions)) $actions[$action] = (int)$row['total'];
            }
            $successes = $pdo->query("
                SELECT customer_id, customer_name, last_action, synced_at,
                       synced_at AS event_at, 1 AS is_latest
                  FROM simplesvet_sync_status
                 WHERE status='synced' AND last_action IN ('ADD', 'REMOVE', 'VERIFIED')
                 ORDER BY synced_at DESC, customer_name ASC
            ")->fetchAll(PDO::FETCH_ASSOC) ?: [];
        }
        $errors = $pdo->query("
            SELECT customer_id, customer_name, status, attempts, last_error, last_attempt_at
              FROM simplesvet_sync_status
             WHERE status IN ('retry', 'manual_review')
             ORDER BY CASE status WHEN 'manual_review' THEN 0 ELSE 1 END, last_attempt_at DESC, customer_name ASC
        ")->fetchAll(PDO::FETCH_ASSOC) ?: [];
        $lastReport = $pdo->query('SELECT MAX(received_at) FROM simplesvet_sync_status')->fetchColumn() ?: null;
    }
} catch (Throwable $e) { $tableExists = false; }

try {
    $printTotals = $pdo->query("
        SELECT SUM(status='printed' AND DATE(printed_at)=CURDATE()) printed_today,
               SUM(status='pending') pending,
               SUM(status='printing') printing,
               SUM(status='retry') retry,
               SUM(status='manual_review') manual_review
          FROM simplesvet_grooming_print_jobs
    ")->fetch(PDO::FETCH_ASSOC) ?: [];
    foreach ($printSummary as $key => $unused) $printSummary[$key] = (int)($printTotals[$key] ?? 0);
    $printJobs = $pdo->query("
        SELECT id, professional_name, file_name, status, attempts, claimed_by,
               printer_name, verification, verified_at, printed_at, last_error,
               created_at, updated_at
          FROM simplesvet_grooming_print_jobs
         ORDER BY created_at DESC, id DESC
         LIMIT 100
    ")->fetchAll(PDO::FETCH_ASSOC) ?: [];
    $printAgent = $pdo->query("
        SELECT active_agent, printer_name, lease_until, last_seen_at,
               IF(lease_until >= NOW(), 1, 0) online
          FROM simplesvet_grooming_print_agent
         WHERE id=1
    ")->fetch(PDO::FETCH_ASSOC) ?: null;
} catch (Throwable $e) {
    $printJobs = [];
    $printAgent = null;
}

$summary['synced'] = array_sum($actions);

$formatDate = static function ($value): string {
    if (!$value) return '-';
    $timestamp = strtotime((string)$value);
    return $timestamp === false ? '-' : date('d/m/Y H:i', $timestamp);
};
$formatDay = static function ($value): string {
    if (!$value) return '-';
    $timestamp = strtotime((string)$value);
    return $timestamp === false ? '-' : date('d/m/Y', $timestamp);
};

$panelTimezone = new DateTimeZone('America/Sao_Paulo');
$now = new DateTimeImmutable('now', $panelTimezone);
$nextRun = $now->setTime((int)$now->format('H'), 0);
if ($nextRun <= $now) $nextRun = $nextRun->modify('+1 hour');
while (((int)$nextRun->format('H')) % 2 !== 0) $nextRun = $nextRun->modify('+1 hour');
$nextRunLabel = $nextRun->format('d/m/Y') . ' às ' . $nextRun->format('H:i');
?>
<section class="sv-page">
  <style>
    .sv-page{font-family:'Nunito',sans-serif;color:#172033;max-width:1180px;margin:0 auto;padding:4px 24px 40px}
    .sv-head{display:flex;justify-content:space-between;gap:20px;align-items:flex-end;margin-bottom:24px}.sv-head h1{font-size:28px;margin:0 0 6px}.sv-head p{margin:0;color:#68758b}
    .sv-refresh{border:0;border-radius:12px;padding:11px 17px;background:#38b6ff;color:#fff;font-weight:800;cursor:pointer}
    .sv-next{display:flex;align-items:center;gap:12px;margin:-8px 0 20px;padding:14px 17px;border:1px solid #cfe9ff;border-radius:15px;background:#eef8ff;color:#245477}.sv-next i{width:35px;height:35px;border-radius:11px;background:#38b6ff;color:#fff;display:grid;place-items:center}.sv-next strong{display:block;color:#123b5c}.sv-next span{font-size:12px;color:#5e7890}
    .sv-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(155px,1fr));gap:14px;margin-bottom:22px}.sv-card{background:#fff;border:1px solid #e7edf5;border-radius:18px;padding:19px;box-shadow:0 5px 18px rgba(28,48,78,.06);font:inherit;color:inherit;text-align:left}.sv-card.is-clickable{cursor:pointer;transition:transform .16s ease,border-color .16s ease,box-shadow .16s ease}.sv-card.is-clickable:hover,.sv-card.is-clickable:focus-visible{transform:translateY(-2px);border-color:#8ed7ff;box-shadow:0 9px 24px rgba(28,48,78,.12);outline:none}
    .sv-card span{display:block;color:#718096;font-size:12px;font-weight:800;text-transform:uppercase;letter-spacing:.05em}.sv-card strong{display:block;font-size:29px;margin-top:5px}.sv-card.ok strong{color:#138a5b}.sv-card.err strong{color:#c24141}.sv-card.warn strong{color:#b7791f}
    .sv-panel{background:#fff;border:1px solid #e7edf5;border-radius:18px;box-shadow:0 5px 18px rgba(28,48,78,.06);overflow:hidden}.sv-panel+.sv-panel{margin-top:22px}.sv-panel-head{padding:18px 20px;border-bottom:1px solid #edf1f6;display:flex;justify-content:space-between;gap:14px;align-items:center;flex-wrap:wrap}.sv-panel-head h2{font-size:18px;margin:0}.sv-updated{font-size:12px;color:#718096}
    .sv-table-wrap{overflow-x:auto}.sv-table{width:100%;border-collapse:collapse}.sv-table th,.sv-table td{padding:14px 18px;text-align:left;border-bottom:1px solid #edf1f6;vertical-align:top}.sv-table th{font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:#718096;background:#f8fafc}.sv-table td{font-size:13px}
    .sv-name{font-weight:800;overflow-wrap:anywhere}.sv-id{font-size:11px;color:#8793a7;margin-top:3px}.sv-reason{min-width:0;white-space:normal;color:#5c6678}.sv-badge{display:inline-flex;align-items:center;border-radius:999px;padding:6px 10px;font-size:11px;line-height:1;font-weight:900;white-space:nowrap}.sv-badge.retry{background:#fff3cd;color:#8a6300}.sv-badge.manual_review{background:#fee2e2;color:#991b1b}.sv-badge.ADD{background:#d1fae5;color:#06603f}.sv-badge.REMOVE{background:#dbeafe;color:#1e40af}.sv-badge.VERIFIED{background:#fef3c7;color:#8a5b00}
    .sv-tools{display:flex;gap:8px;flex-wrap:wrap}.sv-tools input,.sv-tools select{border:1px solid #dce4ee;border-radius:10px;background:#fff;padding:9px 11px;font:inherit;font-size:12px;color:#344054}.sv-success-list{max-height:620px;overflow:auto}.sv-success-list thead th{position:sticky;top:0;z-index:1}
    .sv-period-tools{display:grid;grid-template-columns:minmax(180px,1.5fr) repeat(3,minmax(130px,1fr)) auto;gap:10px;width:100%;padding-top:4px}.sv-field{display:flex;flex-direction:column;gap:5px}.sv-field label{color:#718096;font-size:10px;font-weight:900;text-transform:uppercase;letter-spacing:.05em}.sv-period-tools input{box-sizing:border-box;width:100%;height:39px;border:1px solid #dce4ee;border-radius:10px;background:#fff;padding:8px 10px;font:inherit;font-size:12px;color:#344054}.sv-clear{align-self:end;height:39px;border:1px solid #dce4ee;border-radius:10px;background:#f8fafc;color:#475467;padding:0 14px;font:inherit;font-size:12px;font-weight:900;cursor:pointer}.sv-clear:hover{border-color:#8ed7ff;background:#eef8ff;color:#245477}.sv-results{display:flex;justify-content:space-between;gap:12px;align-items:center;padding:10px 20px;background:#f8fafc;border-bottom:1px solid #edf1f6;color:#667085;font-size:12px;font-weight:800}.sv-results strong{color:#172033}.sv-no-results{padding:42px 22px;text-align:center;color:#68758b}.sv-day-list{display:grid;gap:10px;padding:16px}.sv-day{display:grid;grid-template-columns:minmax(100px,1.4fr) repeat(4,minmax(80px,1fr));gap:10px;align-items:center;padding:13px 15px;border:1px solid #edf1f6;border-radius:13px;background:#fff;color:inherit;text-align:left;width:100%;cursor:pointer;transition:border-color .16s ease,background .16s ease,transform .16s ease}.sv-day:hover,.sv-day:focus-visible{border-color:#8ed7ff;background:#f7fcff;transform:translateY(-1px);outline:none}.sv-day strong{font-size:13px}.sv-day-metric span{display:block;color:#98a2b3;font-size:9px;font-weight:900;text-transform:uppercase}.sv-day-metric b{font-size:16px;color:#344054}
    .sv-errors-list{display:grid;gap:12px;padding:16px}.sv-error-card{display:grid;grid-template-columns:minmax(210px,1.4fr) auto auto minmax(135px,.7fr);gap:16px;align-items:center;padding:17px;border:1px solid #e7edf5;border-radius:15px;background:#fff}.sv-error-cell{min-width:0}.sv-error-label{display:block;margin-bottom:6px;color:#98a2b3;font-size:10px;font-weight:900;text-transform:uppercase;letter-spacing:.06em}.sv-error-reason{grid-column:1/-1;padding-top:14px;border-top:1px solid #edf1f6}.sv-error-message{display:flex;gap:10px;align-items:flex-start;min-width:0}.sv-error-icon{width:30px;height:30px;border-radius:10px;background:#fff1f1;color:#c24141;display:grid;place-items:center;flex:0 0 auto}.sv-error-title{font-weight:800;color:#3c4658;line-height:1.35;overflow-wrap:anywhere}.sv-error-details{margin-top:7px;color:#7a8699;font-size:11px;max-width:100%}.sv-error-details summary{cursor:pointer;font-weight:800;color:#667085}.sv-error-details div{box-sizing:border-box;margin-top:7px;padding:9px 11px;border-radius:9px;background:#f7f9fc;max-width:100%;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}.sv-attempt{font-weight:800;color:#5b6577;white-space:nowrap}.sv-attempt small{display:block;margin-top:3px;color:#98a2b3;font-weight:700}
    .sv-empty{padding:42px 22px;text-align:center;color:#68758b}.sv-empty i{display:block;font-size:38px;color:#21a56f;margin-bottom:10px}
    .sv-print-summary{display:grid;grid-template-columns:repeat(4,minmax(130px,1fr));gap:12px;padding:16px 20px;background:#f8fafc;border-bottom:1px solid #edf1f6}.sv-print-metric{padding:13px 15px;border:1px solid #e7edf5;border-radius:13px;background:#fff}.sv-print-metric span{display:block;color:#718096;font-size:10px;font-weight:900;text-transform:uppercase}.sv-print-metric strong{display:block;margin-top:4px;font-size:23px}.sv-agent{display:flex;align-items:center;gap:9px;color:#5c6678;font-size:12px}.sv-agent-dot{width:10px;height:10px;border-radius:50%;background:#c24141;box-shadow:0 0 0 4px #fee2e2}.sv-agent.online .sv-agent-dot{background:#138a5b;box-shadow:0 0 0 4px #d1fae5}.sv-badge.printed{background:#d1fae5;color:#06603f}.sv-badge.pending{background:#eef2f6;color:#475467}.sv-badge.printing{background:#dbeafe;color:#1e40af}.sv-badge.print-retry{background:#fff3cd;color:#8a6300}.sv-badge.print-manual{background:#fee2e2;color:#991b1b}.sv-print-error{margin-top:5px;color:#c24141;font-size:11px;max-width:390px;white-space:normal;overflow-wrap:anywhere}
    @media(max-width:1050px){.sv-period-tools{grid-template-columns:repeat(2,minmax(0,1fr))}.sv-clear{width:max-content}}
    @media(max-width:900px){.sv-error-card{grid-template-columns:1fr 1fr}.sv-error-reason{grid-column:1/-1}}
    @media(max-width:800px){.sv-cards,.sv-print-summary{grid-template-columns:repeat(2,minmax(0,1fr))}.sv-head{align-items:flex-start;flex-direction:column}.sv-page{padding-left:14px;padding-right:14px}}
    @media(max-width:520px){.sv-error-card{grid-template-columns:1fr}.sv-error-reason{grid-column:1}.sv-next{align-items:flex-start}.sv-period-tools{grid-template-columns:1fr}.sv-clear{width:100%}.sv-results{align-items:flex-start;flex-direction:column}.sv-day{grid-template-columns:1fr 1fr}.sv-day>strong{grid-column:1/-1}}
  </style>
  <div class="sv-head"><div><h1>Sincronização SimplesVet</h1><p>Falhas da marcação automática Vindi → SimplesVet.</p></div><button class="sv-refresh" type="button" onclick="location.reload()"><i class="fa-solid fa-rotate"></i> Atualizar</button></div>
  <div class="sv-next">
    <i class="fa-solid fa-clock"></i>
    <div><strong>Próxima verificação: <?=svh($nextRunLabel)?></strong><span>Execução automática a cada 2 horas, no horário de São Paulo.</span></div>
  </div>
  <div class="sv-panel">
    <div class="sv-panel-head">
      <h2>Impressões — O.S. Banho e Tosa</h2>
      <?php $agentOnline = !empty($printAgent['online']); ?>
      <div class="sv-agent <?=$agentOnline ? 'online' : ''?>">
        <span class="sv-agent-dot"></span>
        <span><?php if ($agentOnline): ?>Agente ativo: <strong><?=svh($printAgent['active_agent'] ?: '-')?></strong> · <?=svh($printAgent['printer_name'] ?: 'impressora padrão')?><?php else: ?>Agente de impressão desconectado<?php endif; ?></span>
      </div>
    </div>
    <div class="sv-print-summary">
      <div class="sv-print-metric"><span>Enviados hoje</span><strong><?=svh($printSummary['printed_today'])?></strong></div>
      <div class="sv-print-metric"><span>Aguardando</span><strong><?=svh($printSummary['pending'])?></strong></div>
      <div class="sv-print-metric"><span>Enviando agora</span><strong><?=svh($printSummary['printing'])?></strong></div>
      <div class="sv-print-metric"><span>Com falha</span><strong><?=svh($printSummary['retry'] + $printSummary['manual_review'])?></strong></div>
    </div>
    <?php if (!$printJobs): ?>
      <div class="sv-empty"><i class="fa-solid fa-print"></i>Nenhuma impressão foi enviada nas últimas 48 horas.</div>
    <?php else: ?>
      <div class="sv-table-wrap"><table class="sv-table">
        <thead><tr><th>Documento</th><th>Status</th><th>Computador / impressora</th><th>Horário</th></tr></thead>
        <tbody>
        <?php foreach ($printJobs as $job):
          $printStatus = (string)$job['status'];
          $statusLabel = match ($printStatus) {
              'printed' => 'Enviado à impressora',
              'printing' => 'Enviando agora',
              'retry' => 'Tentará novamente',
              'manual_review' => 'Verificar impressão',
              default => 'Aguardando computador',
          };
          $statusClass = match ($printStatus) {
              'printed' => 'printed',
              'printing' => 'printing',
              'retry' => 'print-retry',
              'manual_review' => 'print-manual',
              default => 'pending',
          };
        ?>
          <tr>
            <td><div class="sv-name"><?=svh($job['professional_name'] ?: 'Banho e tosa')?></div><div class="sv-id">#<?=svh($job['id'])?> · <?=svh($job['file_name'])?></div></td>
            <td><span class="sv-badge <?=svh($statusClass)?>"><?=svh($statusLabel)?></span><?php if (!empty($job['last_error'])): ?><div class="sv-print-error"><?=svh($job['last_error'])?></div><?php endif; ?></td>
            <td><div class="sv-name"><?=svh($job['claimed_by'] ?: '-')?></div><div class="sv-id"><?=svh($job['printer_name'] ?: ($printStatus === 'printed' ? 'Confirmado pelo agente' : '-'))?></div></td>
            <td><?=svh($formatDate($job['printed_at'] ?: $job['updated_at']))?><div class="sv-id"><?=svh($job['attempts'])?> tentativa(s)</div></td>
          </tr>
        <?php endforeach; ?>
        </tbody>
      </table></div>
    <?php endif; ?>
  </div>
  <div class="sv-cards">
    <div class="sv-card"><span>Total</span><strong><?=svh($summary['total'])?></strong></div>
    <button class="sv-card ok is-clickable" type="button" data-sv-filter="" data-sv-today="<?=$now->format('Y-m-d')?>"><span>Sucesso hoje</span><strong><?=svh($summary['synced'])?></strong></button>
    <button class="sv-card ok is-clickable" type="button" data-sv-filter="ADD" data-sv-today="<?=$now->format('Y-m-d')?>"><span>Acrescentados hoje</span><strong><?=svh($actions['ADD'])?></strong></button>
    <button class="sv-card is-clickable" type="button" data-sv-filter="REMOVE" data-sv-today="<?=$now->format('Y-m-d')?>"><span>Retirados hoje</span><strong><?=svh($actions['REMOVE'])?></strong></button>
    <button class="sv-card warn is-clickable" type="button" data-sv-filter="VERIFIED" data-sv-today="<?=$now->format('Y-m-d')?>"><span>Verificados hoje</span><strong><?=svh($actions['VERIFIED'])?></strong></button>
    <div class="sv-card err"><span>Revisão manual</span><strong><?=svh($summary['manual_review'])?></strong></div>
  </div>
  <div class="sv-panel">
    <div class="sv-panel-head"><h2>Registros com erro</h2><span class="sv-updated">Última atualização: <?=svh($formatDate($lastReport))?></span></div>
    <?php if (!$tableExists): ?>
      <div class="sv-empty"><i class="fa-solid fa-cloud-arrow-up"></i>O primeiro relatório da VPS ainda não foi recebido.</div>
    <?php elseif (!$errors): ?>
      <div class="sv-empty"><i class="fa-solid fa-circle-check"></i>Nenhum erro ativo na sincronização.</div>
    <?php else: ?>
      <div class="sv-errors-list">
      <?php foreach ($errors as $row): ?>
        <article class="sv-error-card">
          <div class="sv-error-cell"><span class="sv-error-label">Cliente</span><div class="sv-name"><?=svh($row['customer_name'])?></div><div class="sv-id">Vindi #<?=svh($row['customer_id'])?></div></div>
          <div class="sv-error-cell"><span class="sv-error-label">Status</span><span class="sv-badge <?=svh($row['status'])?>"><?= $row['status'] === 'manual_review' ? 'Revisão manual' : 'Aguardando verificação' ?></span></div>
          <div class="sv-error-cell"><span class="sv-error-label">Tentativas</span><div class="sv-attempt"><?=svh($row['attempts'])?> de 5</div></div>
          <div class="sv-error-cell"><span class="sv-error-label">Última tentativa</span><?=svh($formatDate($row['last_attempt_at']))?></div>
          <div class="sv-error-reason">
            <span class="sv-error-label">Motivo</span>
            <div class="sv-error-message">
              <span class="sv-error-icon"><i class="fa-solid fa-triangle-exclamation"></i></span>
              <div class="sv-reason">
                <div class="sv-error-title"><?=svh(svFriendlyError((string)($row['last_error'] ?? '')))?></div>
                <details class="sv-error-details"><summary>Ver detalhe técnico</summary><div><?=svh($row['last_error'] ?: 'Erro não informado')?></div></details>
              </div>
            </div>
          </div>
        </article>
      <?php endforeach; ?>
      </div>
    <?php endif; ?>
  </div>

  <div class="sv-panel" id="svCompletedPanel">
    <div class="sv-panel-head">
      <h2>Alterações concluídas</h2>
      <div class="sv-tools">
        <input id="svSuccessSearch" type="search" placeholder="Buscar cliente ou ID" aria-label="Buscar cliente">
        <select id="svActionFilter" aria-label="Filtrar ação">
          <option value="">Todas as ações</option>
          <option value="ADD">Acrescentados</option>
          <option value="REMOVE">Retirados</option>
          <option value="VERIFIED">Verificados</option>
        </select>
      </div>
      <div class="sv-period-tools" aria-label="Filtros por data">
        <div class="sv-field"><label for="svMonthFilter">Mês</label><input id="svMonthFilter" type="month"></div>
        <div class="sv-field"><label for="svDayFilter">Dia específico</label><input id="svDayFilter" type="date"></div>
        <div class="sv-field"><label for="svDateStart">Data inicial</label><input id="svDateStart" type="date"></div>
        <div class="sv-field"><label for="svDateEnd">Data final</label><input id="svDateEnd" type="date"></div>
        <button class="sv-clear" id="svClearFilters" type="button"><i class="fa-solid fa-filter-circle-xmark"></i> Limpar filtros</button>
      </div>
    </div>
    <?php if (!$tableExists || !$successes): ?>
      <div class="sv-empty">Nenhuma alteração concluída foi recebida.</div>
    <?php else: ?>
      <div class="sv-results"><span id="svResultCount" aria-live="polite"></span><span id="svPeriodLabel"></span></div>
      <div class="sv-table-wrap sv-success-list"><table class="sv-table">
        <thead><tr><th>Cliente</th><th>Ação</th><th>Confirmado em</th></tr></thead>
        <tbody id="svSuccessBody">
        <?php foreach ($successes as $row): ?>
          <tr data-action="<?=svh($row['last_action'])?>" data-date="<?=svh(date('Y-m-d', strtotime((string)($row['event_at'] ?? $row['synced_at']))))?>" data-latest="<?=!empty($row['is_latest']) ? '1' : '0'?>" data-search="<?=svh(mb_strtolower($row['customer_name'] . ' ' . $row['customer_id'], 'UTF-8'))?>">
            <td><div class="sv-name"><?=svh($row['customer_name'])?></div><div class="sv-id">Vindi #<?=svh($row['customer_id'])?></div></td>
            <td><span class="sv-badge <?=svh($row['last_action'])?>"><?php
              if ($row['last_action'] === 'REMOVE') echo 'Retirado';
              elseif ($row['last_action'] === 'VERIFIED') echo 'Verificado';
              else echo 'Acrescentado';
            ?></span></td>
            <td>
              <?php if ($row['last_action'] === 'VERIFIED'): ?>
                <div class="sv-name">Acrescentado em <?=svh($formatDate($row['synced_at']))?></div>
                <div class="sv-id">Verificado em <?=svh($formatDate($row['event_at'] ?? null))?></div>
              <?php else: ?>
                <?=svh($formatDate($row['synced_at']))?>
              <?php endif; ?>
            </td>
          </tr>
        <?php endforeach; ?>
        </tbody>
      </table><div class="sv-no-results" id="svNoResults" hidden>Nenhuma pessoa encontrada para os filtros selecionados.</div></div>
    <?php endif; ?>
  </div>

  <div class="sv-panel">
    <div class="sv-panel-head"><h2>Estatísticas por dia</h2><span class="sv-updated">Últimos 14 dias</span></div>
    <?php if (!$dailyStats): ?>
      <div class="sv-empty">As estatísticas diárias aparecerão após o próximo relatório.</div>
    <?php else: ?>
      <div class="sv-day-list">
      <?php foreach ($dailyStats as $day): ?>
        <div class="sv-day" role="button" tabindex="0" data-sv-day="<?=svh($day['stat_date'])?>" title="Ver alterações deste dia">
          <strong><?=svh($formatDay($day['stat_date']))?></strong>
          <div class="sv-day-metric"><span>Sucesso</span><b><?=svh($day['success_count'])?></b></div>
          <div class="sv-day-metric"><span>Acrescentados</span><b><?=svh($day['add_count'])?></b></div>
          <div class="sv-day-metric"><span>Retirados</span><b><?=svh($day['remove_count'])?></b></div>
          <div class="sv-day-metric"><span>Verificados</span><b><?=svh($day['verified_count'])?></b></div>
        </div>
      <?php endforeach; ?>
      </div>
    <?php endif; ?>
  </div>
</section>
<script>
(() => {
  const search = document.getElementById('svSuccessSearch');
  const action = document.getElementById('svActionFilter');
  const month = document.getElementById('svMonthFilter');
  const day = document.getElementById('svDayFilter');
  const start = document.getElementById('svDateStart');
  const end = document.getElementById('svDateEnd');
  const clear = document.getElementById('svClearFilters');
  const resultCount = document.getElementById('svResultCount');
  const periodLabel = document.getElementById('svPeriodLabel');
  const noResults = document.getElementById('svNoResults');
  const body = document.getElementById('svSuccessBody');
  if (!search || !action || !month || !day || !start || !end || !clear || !body) return;

  const formatDate = (value) => {
    if (!value) return '';
    const [year, monthNumber, date] = value.split('-');
    return date ? `${date}/${monthNumber}/${year}` : `${monthNumber}/${year}`;
  };

  const describePeriod = () => {
    if (day.value) return `Dia ${formatDate(day.value)}`;
    if (month.value) return `Mês ${formatDate(month.value)}`;
    if (start.value && end.value) return `${formatDate(start.value)} a ${formatDate(end.value)}`;
    if (start.value) return `A partir de ${formatDate(start.value)}`;
    if (end.value) return `Até ${formatDate(end.value)}`;
    return 'Todo o histórico disponível';
  };

  const filter = () => {
    const term = search.value.trim().toLocaleLowerCase('pt-BR');
    const selected = action.value;
    let visible = 0;
    body.querySelectorAll('tr').forEach((row) => {
      const rowDate = row.dataset.date || '';
      const matchesTerm = !term || (row.dataset.search || '').includes(term);
      const matchesAction = !selected || row.dataset.action === selected;
      const matchesMonth = !month.value || rowDate.startsWith(`${month.value}-`);
      const matchesDay = !day.value || rowDate === day.value;
      const matchesStart = !start.value || rowDate >= start.value;
      const matchesEnd = !end.value || rowDate <= end.value;
      row.hidden = !(matchesTerm && matchesAction && matchesMonth && matchesDay && matchesStart && matchesEnd);
      if (!row.hidden) visible += 1;
    });
    if (resultCount) resultCount.innerHTML = `<strong>${visible}</strong> ${visible === 1 ? 'alteração encontrada' : 'alterações encontradas'}`;
    if (periodLabel) periodLabel.textContent = describePeriod();
    if (noResults) noResults.hidden = visible !== 0;
  };

  const useMonth = () => {
    if (month.value) day.value = start.value = end.value = '';
    filter();
  };
  const useDay = () => {
    if (day.value) month.value = start.value = end.value = '';
    filter();
  };
  const useRange = (changed) => {
    if (start.value || end.value) month.value = day.value = '';
    if (start.value && end.value && start.value > end.value) {
      if (changed === start) end.value = start.value;
      else start.value = end.value;
    }
    filter();
  };

  search.addEventListener('input', filter);
  action.addEventListener('change', filter);
  month.addEventListener('change', useMonth);
  day.addEventListener('change', useDay);
  start.addEventListener('change', () => useRange(start));
  end.addEventListener('change', () => useRange(end));
  clear.addEventListener('click', () => {
    search.value = action.value = month.value = day.value = start.value = end.value = '';
    filter();
  });

  document.querySelectorAll('[data-sv-filter]').forEach((card) => {
    card.addEventListener('click', () => {
      action.value = card.dataset.svFilter || '';
      day.value = card.dataset.svToday || '';
      month.value = start.value = end.value = '';
      filter();
      document.getElementById('svCompletedPanel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });
  document.querySelectorAll('[data-sv-day]').forEach((dayButton) => {
    const openDay = () => {
      action.value = '';
      day.value = dayButton.dataset.svDay || '';
      month.value = start.value = end.value = '';
      filter();
      document.getElementById('svCompletedPanel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
    dayButton.addEventListener('click', openDay);
    dayButton.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openDay();
      }
    });
  });
  filter();
})();
</script>
