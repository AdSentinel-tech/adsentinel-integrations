<?php
/**
 * The plugin's tag-caching rule, exercised without WordPress: the WordPress
 * functions the plugin calls are replaced by in-memory fakes, and the control
 * API by a queue of canned responses.
 *
 * Run: php wordpress/tests/cache-rule-test.php (exit code 1 on any failure).
 * Not shipped in the plugin zip.
 */

define( 'ABSPATH', __DIR__ . '/' );
define( 'HOUR_IN_SECONDS', 3600 );
define( 'DAY_IN_SECONDS', 86400 );

// --- WordPress fakes -------------------------------------------------------

$GLOBALS['fake_options']    = array(
	'adsentinel_api_id'  => 'as_id',
	'adsentinel_api_key' => 'the-key',
);
$GLOBALS['fake_transients'] = array(); // key => array( value, expires_at )
$GLOBALS['fake_now']        = 0;       // offset added to time() for transient expiry
$GLOBALS['fake_responses']  = array(); // queue of array( code, body, cache-control ) or 'error'
$GLOBALS['fake_requests']   = 0;

function add_action() {}
function register_activation_hook() {}
function register_deactivation_hook() {}
function get_option( $name, $default = false ) {
	return array_key_exists( $name, $GLOBALS['fake_options'] ) ? $GLOBALS['fake_options'][ $name ] : $default;
}
function home_url() {
	return 'https://www.example.com';
}
function wp_parse_url( $url, $component ) {
	return parse_url( $url, $component );
}
function fake_time() {
	return time() + $GLOBALS['fake_now'];
}
function get_transient( $key ) {
	if ( ! isset( $GLOBALS['fake_transients'][ $key ] ) ) {
		return false;
	}
	list( $value, $expires_at ) = $GLOBALS['fake_transients'][ $key ];
	if ( fake_time() >= $expires_at ) {
		unset( $GLOBALS['fake_transients'][ $key ] );
		return false;
	}
	return $value;
}
function set_transient( $key, $value, $ttl ) {
	if ( $ttl <= 0 ) {
		throw new Exception( "transient $key set without expiry" );
	}
	$GLOBALS['fake_transients'][ $key ] = array( $value, fake_time() + $ttl );
	return true;
}
function delete_transient( $key ) {
	unset( $GLOBALS['fake_transients'][ $key ] );
	return true;
}
function wp_remote_get() {
	$GLOBALS['fake_requests']++;
	$next = array_shift( $GLOBALS['fake_responses'] );
	if ( null === $next ) {
		throw new Exception( 'unexpected request to the control API' );
	}
	return $next;
}
function is_wp_error( $value ) {
	return 'error' === $value;
}
function wp_remote_retrieve_response_code( $response ) {
	return $response[0];
}
function wp_remote_retrieve_body( $response ) {
	return $response[1];
}
function wp_remote_retrieve_header( $response, $name ) {
	return 'cache-control' === $name ? $response[2] : '';
}

require dirname( __DIR__ ) . '/adsentinel.php';

// --- Helpers ---------------------------------------------------------------

$failures = 0;

function check( $label, $actual, $expected ) {
	global $failures;
	if ( $actual === $expected ) {
		echo "ok   - $label\n";
		return;
	}
	$failures++;
	echo "FAIL - $label: expected " . var_export( $expected, true ) . ', got ' . var_export( $actual, true ) . "\n";
}

function reset_state() {
	$GLOBALS['fake_transients'] = array();
	$GLOBALS['fake_now']        = 0;
	$GLOBALS['fake_responses']  = array();
	$GLOBALS['fake_requests']   = 0;
}

function advance( $seconds ) {
	$GLOBALS['fake_now'] += $seconds;
	// The fallback's fetch time is stored with the real clock: age it too.
	$stale = $GLOBALS['fake_transients'][ ADSENTINEL_TRANSIENT_STALE ][0] ?? null;
	if ( is_array( $stale ) ) {
		$GLOBALS['fake_transients'][ ADSENTINEL_TRANSIENT_STALE ][0]['fetched_at'] -= $seconds;
	}
}

function respond( ...$responses ) {
	$GLOBALS['fake_responses'] = array_merge( $GLOBALS['fake_responses'], $responses );
}

const TAGS = '<script id="t1"></script>';
const OK   = array( 200, TAGS, 'private, max-age=300, stale-while-revalidate=3600' );

// --- Max-age, capped at 900 s ------------------------------------------------

check( 'max-age is honoured', adsentinel_ttl_from_cache_control( 'private, max-age=120' ), 120 );
check( 'max-age is capped at 900 s', adsentinel_ttl_from_cache_control( 'public, max-age=86400' ), 900 );
check( 'no max-age: 300 s', adsentinel_ttl_from_cache_control( '' ), 300 );
check( 'max-age=0: 300 s', adsentinel_ttl_from_cache_control( 'max-age=0' ), 300 );
check( 's-maxage is not max-age', adsentinel_ttl_from_cache_control( 's-maxage=50' ), 300 );

reset_state();
respond( array( 200, TAGS, 'public, max-age=86400' ), OK );
check( 'first render fetches', adsentinel_get_tags_html(), TAGS );
advance( 899 );
adsentinel_get_tags_html();
check( 'still fresh at 899 s', $GLOBALS['fake_requests'], 1 );
advance( 2 );
adsentinel_get_tags_html();
check( 'refetched after 900 s despite max-age=86400', $GLOBALS['fake_requests'], 2 );

// --- Fallback for at most 1 h after the fetch ---------------------------------

reset_state();
respond( OK );
adsentinel_get_tags_html();
advance( 301 );
respond( array( 503, 'down', '' ) );
check( 'outage: the last good tags are served', adsentinel_get_tags_html(), TAGS );
advance( 30 );
check( 'outage, in the back-off: served without a request', adsentinel_get_tags_html(), TAGS );
check( 'one request during the back-off', $GLOBALS['fake_requests'], 2 );
advance( 3600 - 331 - 10 ); // 59 min 50 s after the fetch
respond( 'error' );
check( 'outage at 59 min 50 s: still served', adsentinel_get_tags_html(), TAGS );
advance( 11 ); // the back-off was shortened to the fallback's remaining life
check( 'outage past 1 h: nothing', ( function () {
	respond( 'error' );
	return adsentinel_get_tags_html();
} )(), '' );
advance( 30 );
check( 'outage past 1 h, in the back-off: nothing, no request', adsentinel_get_tags_html(), '' );
check( 'requests so far', $GLOBALS['fake_requests'], 4 );

// --- 401/403/404 clear the fallback at once -----------------------------------

foreach ( array( 401, 403, 404 ) as $status ) {
	reset_state();
	respond( OK );
	adsentinel_get_tags_html();
	advance( 301 );
	respond( array( $status, 'no', '' ) );
	check( "$status: nothing is served", adsentinel_get_tags_html(), '' );
	check( "$status: the fallback is gone", get_transient( ADSENTINEL_TRANSIENT_STALE ), false );
	advance( 61 );
	respond( array( 503, 'down', '' ) );
	check( "$status then an outage: still nothing", adsentinel_get_tags_html(), '' );
}

// --- Back-off after a failure with nothing cached ----------------------------

reset_state();
respond( 'error' );
check( 'first fetch fails: nothing', adsentinel_get_tags_html(), '' );
for ( $i = 0; $i < 5; $i++ ) {
	advance( 10 );
	adsentinel_get_tags_html();
}
check( 'no request for 60 s after a failure', $GLOBALS['fake_requests'], 1 );
advance( 11 );
respond( OK );
check( 'retried after 60 s', adsentinel_get_tags_html(), TAGS );
check( 'two requests in all', $GLOBALS['fake_requests'], 2 );

// --- A 1.0.1 fallback (a bare string, unknown age) is never served -------------

reset_state();
set_transient( ADSENTINEL_TRANSIENT_STALE, TAGS, DAY_IN_SECONDS );
respond( 'error' );
check( 'a 1.0.1 fallback is ignored', adsentinel_get_tags_html(), '' );

echo $failures ? "\n$failures failure(s)\n" : "\nall passed\n";
exit( $failures ? 1 : 0 );
