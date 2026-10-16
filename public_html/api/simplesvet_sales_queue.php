<?php
declare(strict_types=1);

require_once __DIR__ . '/_bootstrap.php';
require_once __DIR__ . '/../db.php';
require_once __DIR__ . '/../includes/simplesvet_sales.php';

apiCors($cfg);
apiRequirePost();
apiRequireBearer($cfg);

function svSalesUuid(): string
{
    $hex = bin2hex(random_bytes(16));
    return substr($hex, 0, 8) . '-' . substr($hex, 8, 4) . '-4' . substr($hex, 13, 3)
        . '-' . dechex((hexdec($hex[16]) & 0x3) | 0x8) . substr($hex, 17, 3)
        . '-' . substr($hex, 20, 12);
}

svSalesEnsureTables($pdo);
$body = apiJsonBody();
$action = strtolower(trim((string)($body['action'] ?? '')));
$maxAttempts = max(1, min(20, (int)cfg($cfg, 'SIMPLESVET_SALES_MAX_ATTEMPTS', '5')));
$receiptMaxAttempts = max(3, $maxAttempts);

try {
    $pdo->exec("DELETE FROM simplesvet_grooming_print_jobs WHERE expires_at < NOW()");

    if (in_array($action, ['grooming_request', 'grooming_heartbeat', 'grooming_release', 'coordinator_status'], true)) {
        $leaseSeconds = max(120, min(1800, (int)cfg($cfg, 'SIMPLESVET_GROOMING_LEASE_SECONDS', '600')));
        $waitingLeaseSeconds = max(30, min(180, (int)cfg($cfg, 'SIMPLESVET_GROOMING_WAITING_LEASE_SECONDS', '90')));
        $pdo->beginTransaction();
        $coordinator = $pdo->query("SELECT * FROM simplesvet_account_coordinator WHERE id=1 FOR UPDATE")
            ->fetch(PDO::FETCH_ASSOC);

        $coordinatorMode = (string)($coordinator['mode'] ?? 'normal');
        $leaseExpired = empty($coordinator['lease_until'])
            || strtotime((string)$coordinator['lease_until']) < time();
        if (in_array($coordinatorMode, ['draining_sales', 'grooming'], true) && $leaseExpired) {
            $pdo->exec("UPDATE simplesvet_account_coordinator
                           SET mode='normal', grooming_requested_at=NULL, sales_cutoff_at=NULL,
                               lease_token=NULL, lease_until=NULL
                         WHERE id=1");
            $coordinator = $pdo->query("SELECT * FROM simplesvet_account_coordinator WHERE id=1 FOR UPDATE")
                ->fetch(PDO::FETCH_ASSOC);
        }

        if ($action === 'grooming_request') {
            if (($coordinator['mode'] ?? 'normal') === 'normal') {
                $waitingUntil = date('Y-m-d H:i:s', time() + $waitingLeaseSeconds);
                $stmt = $pdo->prepare("UPDATE simplesvet_account_coordinator
                               SET mode='draining_sales', grooming_requested_at=NOW(), sales_cutoff_at=NOW(),
                                   lease_token=NULL, lease_until=?
                             WHERE id=1");
                $stmt->execute([$waitingUntil]);
                $coordinator = $pdo->query("SELECT * FROM simplesvet_account_coordinator WHERE id=1 FOR UPDATE")
                    ->fetch(PDO::FETCH_ASSOC);
            }

            if (($coordinator['mode'] ?? '') === 'draining_sales') {
                $waitingUntil = date('Y-m-d H:i:s', time() + $waitingLeaseSeconds);
                $refresh = $pdo->prepare("UPDATE simplesvet_account_coordinator SET lease_until=? WHERE id=1");
                $refresh->execute([$waitingUntil]);
                $cutoff = (string)$coordinator['sales_cutoff_at'];
                $activeStmt = $pdo->query("SELECT COUNT(*) FROM simplesvet_sale_jobs
                                            WHERE status IN ('processing','awaiting_receipt')
                                              AND leased_at >= DATE_SUB(NOW(), INTERVAL 20 MINUTE)");
                $active = (int)$activeStmt->fetchColumn();
                $queuedStmt = $pdo->prepare("SELECT COUNT(*) FROM simplesvet_sale_jobs
                                              WHERE status IN ('pending','retry')
                                                AND (next_attempt_at IS NULL OR next_attempt_at <= NOW())
                                                AND (paid_at IS NULL OR paid_at <= ?)");
                $queuedStmt->execute([$cutoff]);
                $queued = (int)$queuedStmt->fetchColumn();
                if ($active === 0 && $queued === 0) {
                    $token = svSalesUuid();
                    $leaseUntil = date('Y-m-d H:i:s', time() + $leaseSeconds);
                    $stmt = $pdo->prepare("UPDATE simplesvet_account_coordinator
                                             SET mode='grooming', lease_token=?, lease_until=?
                                           WHERE id=1 AND mode='draining_sales'");
                    $stmt->execute([$token, $leaseUntil]);
                    $pdo->commit();
                    apiOut(['ok' => true, 'state' => 'acquired', 'lease_token' => $token,
                        'lease_seconds' => $leaseSeconds]);
                }
                $pdo->commit();
                apiOut(['ok' => true, 'state' => 'waiting_sales', 'active' => $active, 'queued' => $queued]);
            }

            $pdo->commit();
            apiOut(['ok' => true, 'state' => 'busy']);
        }

        $providedToken = trim((string)($body['lease_token'] ?? ''));
        if ($action === 'grooming_heartbeat') {
            if (($coordinator['mode'] ?? '') !== 'grooming'
                || $providedToken === ''
                || !hash_equals((string)($coordinator['lease_token'] ?? ''), $providedToken)) {
                $pdo->rollBack();
                apiOut(['ok' => false, 'error' => 'Reserva da conta expirada ou invalida'], 409);
            }
            $leaseUntil = date('Y-m-d H:i:s', time() + $leaseSeconds);
            $stmt = $pdo->prepare("UPDATE simplesvet_account_coordinator SET lease_until=? WHERE id=1");
            $stmt->execute([$leaseUntil]);
            $pdo->commit();
            apiOut(['ok' => true, 'state' => 'grooming', 'lease_seconds' => $leaseSeconds]);
        }

        if ($action === 'grooming_release') {
            if (($coordinator['mode'] ?? '') !== 'grooming'
                || $providedToken === ''
                || !hash_equals((string)($coordinator['lease_token'] ?? ''), $providedToken)) {
                $pdo->rollBack();
                apiOut(['ok' => false, 'error' => 'Reserva da conta expirada ou invalida'], 409);
            }
            $pdo->exec("UPDATE simplesvet_account_coordinator
                           SET mode='normal', grooming_requested_at=NULL, sales_cutoff_at=NULL,
                               lease_token=NULL, lease_until=NULL
                         WHERE id=1");
            $pdo->commit();
            apiOut(['ok' => true, 'state' => 'normal']);
        }

        $pdo->commit();
        apiOut(['ok' => true, 'state' => (string)($coordinator['mode'] ?? 'normal'),
            'requested_at' => $coordinator['grooming_requested_at'] ?? null,
            'cutoff_at' => $coordinator['sales_cutoff_at'] ?? null]);
    }

    if ($action === 'config') {
        $settings = svSalesGetSettings($pdo, $cfg);
        apiOut([
            'ok' => true,
            'configured' => $settings['configured'],
            'settings' => $settings['configured'] ? [
                'username' => $settings['username'],
                'password' => $settings['password'],
                'unit_name' => $settings['unit_name'],
            ] : null,
        ]);
    }

    if ($action === 'grooming_queues_sync') {
        $queues = $body['queues'] ?? null;
        if (!is_array($queues)) apiOut(['ok' => false, 'error' => 'Lista de filas invalida'], 400);
        apiOut(['ok' => true, 'queues' => svSalesSyncGroomingQueues($pdo, $queues)]);
    }

    if ($action === 'grooming_queues') {
        apiOut(['ok' => true, 'queues' => svSalesGroomingQueues($pdo)]);
    }

    if ($action === 'grooming_print_enqueue') {
        $dedupeKey = strtolower(trim((string)($body['dedupe_key'] ?? '')));
        $professional = mb_substr(trim((string)($body['professional'] ?? '')), 0, 180);
        $fileName = mb_substr(basename((string)($body['file_name'] ?? 'os-banho-tosa.pdf')), 0, 220);
        $encoded = (string)($body['pdf_base64'] ?? '');
        if (!preg_match('/^[a-f0-9]{64}$/', $dedupeKey)) apiOut(['ok' => false, 'error' => 'Chave da impressao invalida'], 400);
        if ($encoded === '' || strlen($encoded) > 16000000) apiOut(['ok' => false, 'error' => 'PDF ausente ou muito grande'], 400);
        $pdf = base64_decode($encoded, true);
        if ($pdf === false || strlen($pdf) < 5 || substr($pdf, 0, 5) !== '%PDF-') {
            apiOut(['ok' => false, 'error' => 'Arquivo PDF invalido'], 400);
        }
        $retentionHours = max(1, min(168, (int)($body['retention_hours'] ?? 48)));
        $expiresAt = date('Y-m-d H:i:s', time() + ($retentionHours * 3600));
        $stmt = $pdo->prepare("
            INSERT INTO simplesvet_grooming_print_jobs
                (dedupe_key, professional_name, file_name, pdf_data, expires_at)
            VALUES (?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id)
        ");
        $stmt->bindValue(1, $dedupeKey);
        $stmt->bindValue(2, $professional);
        $stmt->bindValue(3, $fileName);
        $stmt->bindValue(4, $pdf, PDO::PARAM_LOB);
        $stmt->bindValue(5, $expiresAt);
        $stmt->execute();
        apiOut(['ok' => true, 'job_id' => (int)$pdo->lastInsertId(), 'queued' => $stmt->rowCount() > 0]);
    }

    if ($action === 'grooming_print_claim') {
        $agent = mb_substr(trim((string)($body['agent'] ?? 'Windows')), 0, 180);
        $printer = mb_substr(trim((string)($body['printer'] ?? '')), 0, 180);
        if ($agent === '') apiOut(['ok' => false, 'error' => 'Nome do agente de impressao ausente'], 400);
        $pdo->beginTransaction();
        $agentLease = $pdo->query("SELECT active_agent, printer_name, lease_until FROM simplesvet_grooming_print_agent WHERE id=1 FOR UPDATE")
            ->fetch(PDO::FETCH_ASSOC) ?: [];
        $agentLeaseExpired = empty($agentLease['lease_until']) || strtotime((string)$agentLease['lease_until']) < time();
        $activeAgent = trim((string)($agentLease['active_agent'] ?? ''));
        if ($activeAgent !== '' && $activeAgent !== $agent && !$agentLeaseExpired) {
            $pdo->commit();
            apiOut(['ok' => true, 'job' => null, 'standby' => true, 'active_agent' => $activeAgent]);
        }
        $leaseUntil = date('Y-m-d H:i:s', time() + 60);
        $agentUpdate = $pdo->prepare("UPDATE simplesvet_grooming_print_agent
                                        SET active_agent=?, printer_name=?, lease_until=?, last_seen_at=NOW()
                                      WHERE id=1");
        $agentUpdate->execute([$agent, $printer !== '' ? $printer : null, $leaseUntil]);
        $pdo->exec("UPDATE simplesvet_grooming_print_jobs
                       SET status='retry', lease_token=NULL, claimed_by=NULL, claimed_at=NULL,
                           last_error='Reserva de impressao expirou'
                     WHERE status='printing' AND claimed_at < DATE_SUB(NOW(), INTERVAL 10 MINUTE)");
        $job = $pdo->query("SELECT id, file_name, professional_name, pdf_data
                              FROM simplesvet_grooming_print_jobs
                             WHERE status IN ('pending','retry') AND attempts < 5
                             ORDER BY created_at, id LIMIT 1 FOR UPDATE")->fetch(PDO::FETCH_ASSOC);
        if (!$job) {
            $pdo->commit();
            apiOut(['ok' => true, 'job' => null]);
        }
        $lease = svSalesUuid();
        $stmt = $pdo->prepare("UPDATE simplesvet_grooming_print_jobs
                                 SET status='printing', attempts=attempts+1, lease_token=?, claimed_by=?, claimed_at=NOW(), last_error=NULL
                               WHERE id=?");
        $stmt->execute([$lease, $agent, (int)$job['id']]);
        $pdo->commit();
        apiOut(['ok' => true, 'job' => [
            'id' => (int)$job['id'], 'lease_token' => $lease,
            'file_name' => (string)$job['file_name'],
            'professional' => (string)$job['professional_name'],
            'pdf_base64' => base64_encode((string)$job['pdf_data']),
        ]]);
    }

    if (in_array($action, ['grooming_print_complete', 'grooming_print_fail'], true)) {
        $id = (int)($body['id'] ?? 0);
        $lease = trim((string)($body['lease_token'] ?? ''));
        if ($id <= 0 || $lease === '') apiOut(['ok' => false, 'error' => 'Reserva de impressao invalida'], 400);
        if ($action === 'grooming_print_complete') {
            $printer = mb_substr(trim((string)($body['printer'] ?? '')), 0, 180);
            $verification = mb_substr(trim((string)($body['verification'] ?? 'windows_spooler')), 0, 40);
            $verified = $verification === 'windows_spooler_completed';
            $stmt = $pdo->prepare("UPDATE simplesvet_grooming_print_jobs
                                     SET status=?, printed_at=IF(?, NOW(), NULL), verified_at=NOW(),
                                         printer_name=?, verification=?, lease_token=NULL,
                                         last_error=?
                                   WHERE id=? AND status='printing' AND lease_token=?");
            $stmt->execute([
                $verified ? 'printed' : 'manual_review',
                $verified ? 1 : 0,
                $printer !== '' ? $printer : null,
                $verification,
                $verified ? null : 'Agente antigo: o Windows nao confirmou a conclusao do trabalho na fila',
                $id,
                $lease,
            ]);
        } else {
            $message = mb_substr(trim((string)($body['error'] ?? 'Falha na impressao')), 0, 2000);
            $manualReview = !empty($body['manual_review']);
            $stmt = $pdo->prepare("UPDATE simplesvet_grooming_print_jobs
                                     SET status=IF(? OR attempts >= 5, 'manual_review', 'retry'),
                                         lease_token=NULL, claimed_by=NULL, claimed_at=NULL, last_error=?
                                   WHERE id=? AND status='printing' AND lease_token=?");
            $stmt->execute([$manualReview ? 1 : 0, $message, $id, $lease]);
        }
        if ($stmt->rowCount() !== 1) apiOut(['ok' => false, 'error' => 'Trabalho de impressao nao encontrado'], 409);
        apiOut(['ok' => true]);
    }

    if ($action === 'grooming_print_stats') {
        $counts = [];
        foreach ($pdo->query('SELECT status, COUNT(*) total FROM simplesvet_grooming_print_jobs GROUP BY status')->fetchAll(PDO::FETCH_ASSOC) as $row) {
            $counts[(string)$row['status']] = (int)$row['total'];
        }
        $agent = $pdo->query("SELECT active_agent, printer_name, lease_until, last_seen_at,
                                     IF(lease_until >= NOW(), 1, 0) online
                                FROM simplesvet_grooming_print_agent WHERE id=1")
            ->fetch(PDO::FETCH_ASSOC) ?: null;
        apiOut(['ok' => true, 'jobs' => $counts, 'agent' => $agent]);
    }

    if ($action === 'stats') {
        $counts = [];
        foreach ($pdo->query('SELECT status, COUNT(*) total FROM simplesvet_sale_jobs GROUP BY status')->fetchAll(PDO::FETCH_ASSOC) as $row) {
            $counts[(string)$row['status']] = (int)$row['total'];
        }
        $mappingCounts = [];
        foreach ($pdo->query('SELECT mapping_status, COUNT(*) total FROM simplesvet_product_mappings GROUP BY mapping_status')->fetchAll(PDO::FETCH_ASSOC) as $row) {
            $mappingCounts[(string)$row['mapping_status']] = (int)$row['total'];
        }
        apiOut(['ok' => true, 'jobs' => $counts, 'mappings' => $mappingCounts]);
    }

    if ($action === 'retry_now') {
        $billId = (int)($body['bill_id'] ?? 0);
        if ($billId <= 0) apiOut(['ok' => false, 'error' => 'bill_id invalido'], 400);
        $allowedStatus = !empty($body['confirm_no_sale']) ? "('retry','manual_review')" : "('retry')";
        $stmt = $pdo->prepare("
            UPDATE simplesvet_sale_jobs
               SET status='pending', attempts=0, next_attempt_at=NOW(), last_error=NULL
             WHERE bill_id=? AND status IN {$allowedStatus} AND simplesvet_sale_id IS NULL
        ");
        $stmt->execute([$billId]);
        apiOut(['ok' => true, 'released' => $stmt->rowCount()]);
    }

    if ($action === 'retry_receipt') {
        $billId = (int)($body['bill_id'] ?? 0);
        if ($billId <= 0) apiOut(['ok' => false, 'error' => 'bill_id invalido'], 400);
        // Recupera imediatamente uma reserva interrompida, mas somente quando
        // o codigo da venda existente ja foi salvo no checkpoint.
        $stmt = $pdo->prepare("
            UPDATE simplesvet_sale_jobs
               SET status='awaiting_receipt', attempts=0, next_attempt_at=NOW(),
                   last_error='Baixa liberada para nova tentativa', lease_token=NULL, leased_at=NULL
             WHERE bill_id=?
               AND status IN ('awaiting_receipt','manual_review')
               AND COALESCE(simplesvet_sale_id,'')<>''
        ");
        $stmt->execute([$billId]);
        apiOut(['ok' => true, 'released' => $stmt->rowCount()]);
    }

    if ($action === 'manual_review_receipt') {
        $billId = (int)($body['bill_id'] ?? 0);
        if ($billId <= 0) apiOut(['ok' => false, 'error' => 'bill_id invalido'], 400);
        $message = mb_substr(trim((string)($body['error'] ?? 'Concluir a baixa em revisao manual')), 0, 8000);
        $stmt = $pdo->prepare("
            UPDATE simplesvet_sale_jobs
               SET status='manual_review', last_error=?, next_attempt_at=NULL,
                   lease_token=NULL, leased_at=NULL
             WHERE bill_id=? AND COALESCE(simplesvet_sale_id,'')<>''
               AND status IN ('awaiting_receipt','manual_review')
        ");
        $stmt->execute([$message, $billId]);
        apiOut(['ok' => true, 'updated' => $stmt->rowCount()]);
    }

    if ($action === 'claim') {
        $limit = max(1, min(20, (int)($body['limit'] ?? 5)));
        $leaseToken = svSalesUuid();
        $pdo->beginTransaction();
        $coordinator = $pdo->query("SELECT mode, sales_cutoff_at, lease_until
                                      FROM simplesvet_account_coordinator WHERE id=1 FOR UPDATE")
            ->fetch(PDO::FETCH_ASSOC);
        $coordinatorMode = (string)($coordinator['mode'] ?? 'normal');
        $leaseExpired = empty($coordinator['lease_until'])
            || strtotime((string)$coordinator['lease_until']) < time();
        if (in_array($coordinatorMode, ['draining_sales', 'grooming'], true) && $leaseExpired) {
            $pdo->exec("UPDATE simplesvet_account_coordinator
                           SET mode='normal', grooming_requested_at=NULL, sales_cutoff_at=NULL,
                               lease_token=NULL, lease_until=NULL
                         WHERE id=1");
            $coordinator['mode'] = 'normal';
            $coordinator['sales_cutoff_at'] = null;
        }
        if (($coordinator['mode'] ?? 'normal') === 'grooming') {
            $pdo->commit();
            apiOut(['ok' => true, 'jobs' => [], 'paused_by' => 'grooming']);
        }
        // Uma queda pode ocorrer depois de a venda ter sido criada no SimplesVet.
        // Por seguranca, tarefa abandonada nunca volta automaticamente para criacao.
        $pdo->exec("
            UPDATE simplesvet_sale_jobs
               SET status='manual_review',
                   last_error='Execucao interrompida; confirme no SimplesVet usando a referencia VINDI antes de tentar novamente',
                   lease_token=NULL, leased_at=NULL, next_attempt_at=NULL
             WHERE status='processing' AND leased_at < DATE_SUB(NOW(), INTERVAL 20 MINUTE)
        ");
        // Se a queda ocorreu depois do checkpoint, a venda ja existe. Libera
        // somente a retomada da baixa; a etapa de criacao nunca sera repetida.
        $pdo->exec("
            UPDATE simplesvet_sale_jobs
               SET last_error='Execucao interrompida depois da criacao; a baixa sera retomada pela venda existente',
                   lease_token=NULL, leased_at=NULL, next_attempt_at=NOW()
             WHERE status='awaiting_receipt' AND lease_token IS NOT NULL
               AND leased_at < DATE_SUB(NOW(), INTERVAL 20 MINUTE)
        ");
        $cutoffSql = ($coordinator['mode'] ?? 'normal') === 'draining_sales'
            ? " AND (paid_at IS NULL OR paid_at <= " . $pdo->quote((string)$coordinator['sales_cutoff_at']) . ")"
            : '';
        $stmt = $pdo->prepare("
            SELECT id, source_payload, status, simplesvet_sale_id
              FROM simplesvet_sale_jobs
             WHERE (
                    (status IN ('pending','retry') AND (next_attempt_at IS NULL OR next_attempt_at <= NOW()))
                    OR
                    (status='awaiting_receipt'
                     AND attempts < {$receiptMaxAttempts}
                     AND (next_attempt_at IS NULL OR next_attempt_at <= NOW())
                     AND lease_token IS NULL)
                   )
               {$cutoffSql}
             ORDER BY paid_at ASC, id ASC
             LIMIT {$limit}
             FOR UPDATE
        ");
        $stmt->execute();
        $ids = [];
        $markManual = $pdo->prepare("
            UPDATE simplesvet_sale_jobs
               SET status='manual_payment', next_attempt_at=NULL
             WHERE id=? AND status IN ('pending','retry')
        ");
        foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $row) {
            // Ultima verificacao antes do robo: pagamento em dinheiro nunca vira venda automatica.
            $decoded = json_decode((string)($row['source_payload'] ?? ''), true);
            $bill = is_array($decoded) ? ($decoded['event']['data']['bill'] ?? []) : [];
            if (in_array($row['status'], ['pending', 'retry'], true)
                && is_array($bill) && svSalesManualPaymentMethod($bill) !== null) {
                $markManual->execute([(int)$row['id']]);
                continue;
            }
            $ids[] = (int)$row['id'];
        }
        if ($ids) {
            $marks = implode(',', array_fill(0, count($ids), '?'));
            $update = $pdo->prepare("
                UPDATE simplesvet_sale_jobs
                   SET status=CASE WHEN COALESCE(simplesvet_sale_id,'')<>'' THEN 'awaiting_receipt' ELSE 'processing' END,
                       attempts=attempts+1,
                       lease_token=?, leased_at=NOW(), last_error=NULL
                 WHERE id IN ({$marks})
            ");
            $update->execute(array_merge([$leaseToken], $ids));
        }
        $pdo->commit();

        $jobs = [];
        if ($ids) {
            $marks = implode(',', array_fill(0, count($ids), '?'));
            $read = $pdo->prepare("
                SELECT id, bill_id, customer_id, customer_name, amount, paid_at,
                       attempts, lease_token, simplesvet_sale_id, status, source_payload
                  FROM simplesvet_sale_jobs
                 WHERE id IN ({$marks}) AND lease_token=?
                 ORDER BY paid_at ASC, id ASC
            ");
            $read->execute(array_merge($ids, [$leaseToken]));
            $jobs = $read->fetchAll(PDO::FETCH_ASSOC) ?: [];
            foreach ($jobs as &$job) {
                $decoded = json_decode((string)($job['source_payload'] ?? ''), true);
                $job['source'] = is_array($decoded) ? $decoded : null;
                $bill = is_array($decoded) ? ($decoded['event']['data']['bill'] ?? []) : [];
                $job['product_mappings'] = is_array($bill)
                    ? svSalesMappingsForItems($pdo, svSalesBillItems($bill))
                    : [];
                unset($job['source_payload']);
            }
            unset($job);
        }
        apiOut(['ok' => true, 'jobs' => $jobs,
            'coordinator' => (string)($coordinator['mode'] ?? 'normal')]);
    }

    if (!in_array($action, ['checkpoint', 'complete', 'fail'], true)) {
        apiOut(['ok' => false, 'error' => 'Acao invalida'], 400);
    }

    $id = (int)($body['id'] ?? 0);
    $leaseToken = trim((string)($body['lease_token'] ?? ''));
    if ($id <= 0 || $leaseToken === '') {
        apiOut(['ok' => false, 'error' => 'Id ou lease_token invalido'], 400);
    }

    $check = $pdo->prepare("SELECT attempts, status FROM simplesvet_sale_jobs WHERE id=? AND status IN ('processing','awaiting_receipt') AND lease_token=? LIMIT 1");
    $check->execute([$id, $leaseToken]);
    $activeJob = $check->fetch(PDO::FETCH_ASSOC);
    if (!$activeJob) apiOut(['ok' => false, 'error' => 'Tarefa nao encontrada ou lease expirado'], 409);
    $attempts = (int)$activeJob['attempts'];

    if ($action === 'checkpoint') {
        if ($activeJob['status'] !== 'processing') apiOut(['ok' => false, 'error' => 'Checkpoint ja registrado'], 409);
        $saleId = mb_substr(trim((string)($body['simplesvet_sale_id'] ?? '')), 0, 80);
        if ($saleId === '') apiOut(['ok' => false, 'error' => 'Codigo da venda SimplesVet obrigatorio'], 400);
        $result = json_encode($body['result'] ?? ['stage' => 'sale_created'], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        $stmt = $pdo->prepare("
            UPDATE simplesvet_sale_jobs
               SET status='awaiting_receipt', simplesvet_sale_id=?, result_payload=?
             WHERE id=? AND status='processing' AND lease_token=?
        ");
        $stmt->execute([$saleId, $result ?: null, $id, $leaseToken]);
        apiOut(['ok' => true, 'status' => 'awaiting_receipt']);
    }

    if ($action === 'complete') {
        $result = json_encode($body['result'] ?? [], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        $saleId = mb_substr(trim((string)($body['simplesvet_sale_id'] ?? '')), 0, 80);
        $stmt = $pdo->prepare("
            UPDATE simplesvet_sale_jobs
               SET status='completed', simplesvet_sale_id=?, result_payload=?,
                   completed_at=NOW(), next_attempt_at=NULL, lease_token=NULL, leased_at=NULL
             WHERE id=? AND status IN ('processing','awaiting_receipt') AND lease_token=?
        ");
        $stmt->execute([$saleId !== '' ? $saleId : null, $result ?: null, $id, $leaseToken]);
        apiOut(['ok' => true]);
    }

    $error = mb_substr(trim((string)($body['error'] ?? 'Falha nao informada')), 0, 8000);
    $receiptPending = $activeJob['status'] === 'awaiting_receipt';
    $requestedManualReview = !empty($body['manual_review']);
    $manualReview = $requestedManualReview || (int)$attempts >= $maxAttempts;
    $failureStatus = $requestedManualReview
        ? 'manual_review'
        : ($receiptPending ? 'awaiting_receipt' : ($manualReview ? 'manual_review' : 'retry'));
    $stmt = $pdo->prepare("
        UPDATE simplesvet_sale_jobs
           SET status=?, last_error=?, next_attempt_at=?, lease_token=NULL, leased_at=NULL
         WHERE id=? AND status IN ('processing','awaiting_receipt') AND lease_token=?
    ");
    $nextAttempt = ($failureStatus === 'awaiting_receipt' && (int)$attempts < $receiptMaxAttempts)
        || $failureStatus === 'retry'
        ? date('Y-m-d H:i:s', time() + 15 * 60)
        : null;
    $stmt->execute([
        $failureStatus,
        $error,
        $nextAttempt,
        $id,
        $leaseToken,
    ]);
    apiOut(['ok' => true, 'status' => $failureStatus]);
} catch (Throwable $e) {
    if ($pdo->inTransaction()) $pdo->rollBack();
    apiOut(['ok' => false, 'error' => 'Falha ao processar fila de vendas do SimplesVet'], 500);
}
