<?php

declare(strict_types=1);

$localConfig = [];
$configPath = __DIR__ . '/config.local.php';
if (is_file($configPath)) {
    $loaded = require $configPath;
    if (is_array($loaded)) {
        $localConfig = $loaded;
    }
}

header('Content-Type: application/json; charset=utf-8');

if ($_SERVER['REQUEST_METHOD'] !== 'GET') {
    respond(405, ['error' => 'Method not allowed', 'data' => null]);
}

$mode = isset($_GET['mode']) ? (string) $_GET['mode'] : '';
$targetUrl = isset($_GET['url']) ? trim((string) $_GET['url']) : '';
$strategy = isset($_GET['strategy']) ? (string) $_GET['strategy'] : '';
$softFail = isset($_GET['soft']) && $_GET['soft'] === '1';

if ($targetUrl === '' || !filter_var($targetUrl, FILTER_VALIDATE_URL)) {
    respond(400, ['error' => 'URL invalide.', 'data' => null]);
}

$scheme = (string) parse_url($targetUrl, PHP_URL_SCHEME);
$host = strtolower((string) parse_url($targetUrl, PHP_URL_HOST));

if (!in_array($scheme, ['http', 'https'], true)) {
    respond(400, ['error' => 'Seules les URL HTTP(S) sont autorisees.', 'data' => null]);
}

if ($host === '' || isPrivateHost($host)) {
    respond(400, ['error' => 'Cible non autorisee.', 'data' => null]);
}

if ($mode === 'pagespeed') {
    $targetUrl = appendPageSpeedApiKey($targetUrl, resolvePageSpeedApiKey($localConfig));
}

[$statusCode, $body, $error] = fetchRemote($targetUrl, $mode);

if ($error !== null) {
    if ($softFail) {
        respond(200, ['data' => null, 'missing' => true]);
    }
    respond(502, ['error' => "Echec de collecte distante: {$error}", 'data' => null]);
}

if ($statusCode >= 400) {
    if ($softFail) {
        respond(200, ['data' => null, 'missing' => true, 'status' => $statusCode]);
    }

    respond($statusCode, ['error' => buildRemoteErrorMessage($mode, $statusCode, $strategy), 'data' => null]);
}

switch ($mode) {
    case 'pagespeed':
        $json = json_decode($body, true);
        if (!is_array($json)) {
            if ($softFail) {
                respond(200, ['data' => null, 'missing' => true]);
            }
            respond(502, ['error' => 'Reponse Google PageSpeed invalide.', 'data' => null]);
        }
        respond(200, ['data' => $json]);
        break;

    case 'html':
    case 'text':
        respond(200, ['data' => $body]);
        break;

    default:
        respond(400, ['error' => 'Mode proxy inconnu.', 'data' => null]);
}

function resolvePageSpeedApiKey(array $localConfig): ?string
{
    $candidates = [
        getenv('AUDITFLOW_PAGESPEED_API_KEY') ?: null,
        getenv('GOOGLE_PAGESPEED_API_KEY') ?: null,
        $localConfig['pagespeed_api_key'] ?? null,
    ];

    foreach ($candidates as $candidate) {
        if (is_string($candidate) && trim($candidate) !== '') {
            return trim($candidate);
        }
    }

    return null;
}

function appendPageSpeedApiKey(string $url, ?string $apiKey): string
{
    if ($apiKey === null || str_contains($url, 'key=')) {
        return $url;
    }

    $separator = str_contains($url, '?') ? '&' : '?';
    return $url . $separator . 'key=' . rawurlencode($apiKey);
}

function fetchRemote(string $url, string $mode = ''): array
{
    if (!function_exists('curl_init')) {
        return [0, '', 'cURL indisponible sur ce serveur PHP.'];
    }

    $attempts = buildCurlAttempts($mode);
    $lastError = null;

    foreach ($attempts as $options) {
        $ch = curl_init($url);
        curl_setopt_array($ch, $options);
        $raw = curl_exec($ch);

        if ($raw === false) {
            $lastError = curl_error($ch);
            curl_close($ch);
            if (!isSslIssuerError((string) $lastError)) {
                break;
            }
            continue;
        }

        $statusCode = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        curl_close($ch);
        return [$statusCode, (string) $raw, null];
    }

    return [0, '', $lastError ?? 'Erreur reseau inconnue.'];
}

function buildCurlAttempts(string $mode = ''): array
{
    $strict = defaultCurlOptions();
    $caBundle = detectCaBundle();
    if ($caBundle !== null) {
        $strict[CURLOPT_CAINFO] = $caBundle;
    }

    $strictHttp11 = $strict;
    $strictHttp11[CURLOPT_HTTP_VERSION] = CURL_HTTP_VERSION_1_1;
    $strictHttp11[CURLOPT_IPRESOLVE] = CURL_IPRESOLVE_V4;

    $relaxed = defaultCurlOptions();
    $relaxed[CURLOPT_SSL_VERIFYPEER] = false;
    $relaxed[CURLOPT_SSL_VERIFYHOST] = 0;
    $relaxed[CURLOPT_HTTP_VERSION] = CURL_HTTP_VERSION_1_1;
    $relaxed[CURLOPT_IPRESOLVE] = CURL_IPRESOLVE_V4;

    if ($mode === 'pagespeed') {
        $strict[CURLOPT_TIMEOUT] = 40;
        $strict[CURLOPT_CONNECTTIMEOUT] = 15;
        $strict[CURLOPT_HTTP_VERSION] = CURL_HTTP_VERSION_1_1;
        $strict[CURLOPT_IPRESOLVE] = CURL_IPRESOLVE_V4;

        $strictHttp11[CURLOPT_TIMEOUT] = 40;
        $strictHttp11[CURLOPT_CONNECTTIMEOUT] = 15;

        $relaxed[CURLOPT_TIMEOUT] = 40;
        $relaxed[CURLOPT_CONNECTTIMEOUT] = 15;
    }

    return [$strict, $strictHttp11, $relaxed];
}

function defaultCurlOptions(): array
{
    return [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_FOLLOWLOCATION => true,
        CURLOPT_MAXREDIRS => 5,
        CURLOPT_CONNECTTIMEOUT => 10,
        CURLOPT_TIMEOUT => 25,
        CURLOPT_ENCODING => '',
        CURLOPT_USERAGENT => 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
        CURLOPT_HTTPHEADER => [
            'Accept: application/json, text/html, text/plain;q=0.9, */*;q=0.8',
            'Accept-Language: fr-FR,fr;q=0.9,en;q=0.8'
        ],
        CURLOPT_HEADER => false,
        CURLOPT_SSL_VERIFYPEER => true,
        CURLOPT_SSL_VERIFYHOST => 2,
        CURLOPT_HTTP_VERSION => CURL_HTTP_VERSION_2TLS,
    ];
}

function detectCaBundle(): ?string
{
    $candidates = [
        ini_get('curl.cainfo') ?: null,
        ini_get('openssl.cafile') ?: null,
        'C:/MAMP/bin/apache/bin/cacert.pem',
        'C:/MAMP/bin/phpMyAdmin/libraries/certs/cacert.pem',
        'C:/MAMP/bin/phpMyAdmin5/libraries/certs/cacert.pem',
    ];

    foreach ($candidates as $candidate) {
        if (is_string($candidate) && $candidate !== '' && is_file($candidate)) {
            return $candidate;
        }
    }

    return null;
}

function isSslIssuerError(string $error): bool
{
    $value = strtolower($error);
    return str_contains($value, 'ssl certificate problem')
        || str_contains($value, 'unable to get local issuer certificate')
        || str_contains($value, 'certificate verify failed');
}

function buildRemoteErrorMessage(string $mode, int $statusCode, string $strategy): string
{
    if ($mode === 'pagespeed') {
        if ($statusCode === 403) {
            return 'Google PageSpeed a refuse la requete (verifier la cle API, les restrictions de cle et l activation de l API PageSpeed Insights).';
        }
        if ($statusCode === 429) {
            return 'Google PageSpeed a refuse la requete (quota ou limite temporaire atteinte).';
        }
        if ($statusCode === 400) {
            return 'Google PageSpeed a refuse la requete (verifier la cle API et l activation de l API dans Google Cloud).';
        }
        return "Google PageSpeed indisponible pour {$strategy} (HTTP {$statusCode}).";
    }

    return "Source distante indisponible (HTTP {$statusCode}).";
}

function isPrivateHost(string $host): bool
{
    if (in_array($host, ['localhost', '127.0.0.1', '::1'], true)) {
        return true;
    }

    if (filter_var($host, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4)) {
        return !filter_var($host, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE);
    }

    if (filter_var($host, FILTER_VALIDATE_IP, FILTER_FLAG_IPV6)) {
        return !filter_var($host, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE);
    }

    return false;
}

function respond(int $statusCode, array $payload): void
{
    http_response_code($statusCode);
    echo json_encode($payload, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    exit;
}
