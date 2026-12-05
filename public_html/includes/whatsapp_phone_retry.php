<?php
declare(strict_types=1);

if (!function_exists('waRetryNormalizeBrPhone')) {
    function waRetryNormalizeBrPhone(?string $raw): string
    {
        $digits = preg_replace('/\D+/', '', (string)$raw) ?? '';
        if ($digits !== '' && strlen($digits) <= 11) {
            $digits = '55' . $digits;
        }

        return preg_match('/^55\d{10,11}$/', $digits) ? $digits : '';
    }
}

if (!function_exists('vindiPickPhone')) {
    // Vindi guarda telefones em phones[] ({phone_type, number}); varre todos, celular primeiro, e ignora lixo.
    function vindiPickPhone($customer): string
    {
        if (!is_array($customer)) {
            return '';
        }

        $list = [$customer['phone_number'] ?? null, $customer['mobile'] ?? null, $customer['phone'] ?? null];
        foreach ((is_array($customer['phones'] ?? null) ? $customer['phones'] : []) as $p) {
            $num = is_array($p) ? ($p['number'] ?? $p['phone_number'] ?? null) : $p;
            if (is_array($p) && ($p['phone_type'] ?? '') === 'mobile') {
                array_unshift($list, $num);
            } else {
                $list[] = $num;
            }
        }
        $meta = $customer['metadata'] ?? null;
        if (is_array($meta)) {
            array_push($list, $meta['whatsapp'] ?? null, $meta['telefone'] ?? null, $meta['phone'] ?? null);
        }

        foreach ($list as $cand) {
            if (!is_scalar($cand)) {
                continue;
            }
            $phone = waRetryNormalizeBrPhone(ltrim(preg_replace('/\D+/', '', (string)$cand) ?? '', '0'));
            if ($phone !== '') {
                return $phone;
            }
        }

        return '';
    }
}

if (!function_exists('vindiFetchCustomerPhone')) {
    /**
     * GET /customers/{id} com timeout e novas tentativas (429/5xx/rede).
     * Retorna ['phone' => '55...' ou '', 'error' => null ou 'HTTP 429 ...'].
     * error != null significa que a CONSULTA falhou, não que o cliente está sem número.
     */
    function vindiFetchCustomerPhone(int $customerId, string $base, string $apiKey): array
    {
        if ($customerId <= 0 || $apiKey === '') {
            return ['phone' => '', 'error' => 'customer_id ou VINDI_API_KEY ausente'];
        }

        $url = rtrim($base, '/') . '/customers/' . $customerId;
        $error = null;
        for ($attempt = 1; $attempt <= 4; $attempt++) {
            $ch = curl_init($url);
            curl_setopt_array($ch, [
                CURLOPT_RETURNTRANSFER => true,
                CURLOPT_CONNECTTIMEOUT => 10,
                CURLOPT_TIMEOUT => 20,
                CURLOPT_HTTPHEADER => [
                    'Accept: application/json',
                    'Authorization: Basic ' . base64_encode($apiKey . ':'),
                ],
            ]);
            $res = curl_exec($ch);
            $http = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
            $curlErr = curl_error($ch);
            curl_close($ch);

            if ($res !== false && $http >= 200 && $http < 300) {
                $json = json_decode((string)$res, true);
                $customer = is_array($json) ? ($json['customer'] ?? $json) : null;
                return is_array($customer)
                    ? ['phone' => vindiPickPhone($customer), 'error' => null]
                    : ['phone' => '', 'error' => 'resposta da Vindi não é JSON'];
            }

            $error = "HTTP {$http}" . ($curlErr !== '' ? " {$curlErr}" : '');
            if ($http >= 400 && $http < 500 && $http !== 429) {
                break; // 401/404 etc. não melhoram tentando de novo
            }
            if ($attempt < 4) {
                // shortcut: backoff fixo (2s, 4s, 8s + jitter) em vez de ler Rate-Limit-Reset; trocar por fila se 429 continuar nos logs
                usleep((2 ** $attempt) * 1000000 + random_int(0, 1000000));
            }
        }

        return ['phone' => '', 'error' => $error];
    }
}

if (!function_exists('waRetryLooksLikePhoneFailure')) {
    function waRetryLooksLikePhoneFailure(array $response, ?string $curlError = null): bool
    {
        if ($curlError) {
            return false;
        }

        $error = $response['error'] ?? [];
        $code = is_array($error) ? (string)($error['code'] ?? '') : '';
        $sub = is_array($error) ? (string)($error['error_subcode'] ?? '') : '';
        $message = is_array($error) ? (string)($error['message'] ?? '') : '';
        $details = is_array($error) ? (string)($error['error_data']['details'] ?? '') : '';
        $hay = strtolower($code . ' ' . $sub . ' ' . $message . ' ' . $details . ' ' . json_encode($response, JSON_UNESCAPED_UNICODE));

        if (in_array($code, ['131026'], true)) {
            return true;
        }

        if ($code === '100' && preg_match('/phone|telefone|recipient|destinat|wa_id|to parameter|numero|n[uú]mero|number|invalid|inv[aá]lid/', $hay)) {
            return true;
        }

        return preg_match('/phone|telefone|recipient|destinat|wa_id|to parameter|numero|n[uú]mero|number|invalid phone|not a valid|inv[aá]lid/', $hay) === 1;
    }
}
