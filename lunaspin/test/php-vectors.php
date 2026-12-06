<?php
// Checks the PHP twin against test/vectors.json (the same answers the JS rules give).
// Run: php test/php-vectors.php
require __DIR__ . '/../php/lunaspin-core.php';

$v    = json_decode( file_get_contents( __DIR__ . '/vectors.json' ), true, 512, JSON_THROW_ON_ERROR );
$pass = 0;
$fail = 0;
function check( string $what, $got, $want ): void {
	global $pass, $fail;
	if ( $got === $want ) {
		$pass++;
	} else {
		$fail++;
		fwrite( STDERR, "FAIL {$what}\n  got  " . json_encode( $got, JSON_UNESCAPED_UNICODE ) . "\n  want " . json_encode( $want, JSON_UNESCAPED_UNICODE ) . "\n" );
	}
}

$has_nfc = class_exists( 'Normalizer' );
foreach ( $v['tidy'] as $i => $t ) {
	if ( ! $has_nfc && preg_match( '/\x{0301}/u', $t['in'] ) ) {
		continue; // NFC needs intl; the browser does it, the server then only checks.
	}
	check( "tidy #{$i}", lunaspin_tidy( $t['in'] ), $t['out'] );
}
foreach ( $v['listCommitment'] as $i => $t ) {
	check( "listCommitment #{$i}", lunaspin_list_commitment( $t['items'] ), $t['hash'] );
}
foreach ( $v['rules'] as $i => $t ) {
	check( "rulesList #{$i}", lunaspin_rules_list( $t['rules'] ), $t['list'] );
	check( "rules #{$i}", lunaspin_rules_commitment( $t['rules'] ), $t['hash'] );
}
foreach ( $v['entryHash'] as $i => $t ) {
	check( "entryHash #{$i}", lunaspin_entry_hash( $t['salt'], $t['name'] ), $t['hash'] );
}
foreach ( $v['grouped'] as $i => $t ) {
	$names = $t['names'];
	$salts = $t['salts'];
	if ( null === $names ) {
		$names = array();
		$salts = array();
		for ( $k = 0; $k < $t['count']; $k++ ) {
			$names[] = '@member' . $k;
			$salts[] = substr( hash( 'sha256', 'entry-' . $k ), 0, 32 );
		}
	}
	$bytes = lunaspin_entry_bytes( $names, $salts );
	if ( null !== $t['entries'] ) {
		check( "grouped #{$i} entries", str_split( bin2hex( $bytes ), 64 ), $t['entries'] );
	}
	check( "grouped #{$i} groups", lunaspin_groups_of( $bytes, $t['group'] ), $t['groups'] );
	check( "grouped #{$i} list", lunaspin_list_commitment( lunaspin_grouped_items( $t['count'], $t['groups'] ) ), $t['listFp'] );
	$lock = lunaspin_lock_spin( array( 'names' => $names, 'rules' => array( 'mode' => 'pick', 'list' => 'private', 'group' => $t['group'], 'title' => '' ), 'salt' => str_repeat( '00', 32 ), 'entrySalts' => $salts ) );
	check( "grouped #{$i} lock, hex salts", $lock['listFp'], $t['listFp'] );
	$lock2 = lunaspin_lock_spin( array( 'names' => $names, 'rules' => array( 'mode' => 'pick', 'list' => 'private', 'group' => $t['group'], 'title' => '' ), 'salt' => str_repeat( '00', 32 ), 'entrySalts' => hex2bin( implode( '', $salts ) ) ) );
	check( "grouped #{$i} lock, packed salts", $lock2['seed'], $lock['seed'] );
	$me   = $t['count'] - 1; // the last entry, in the last (often short) group
	$g    = intdiv( $me, $t['group'] );
	$part = str_split( bin2hex( substr( $lock['entries'], 32 * $g * $t['group'], 32 * $t['group'] ) ), 64 );
	check( "grouped #{$i} an entrant is found", lunaspin_entry_in_group( $t['group'], $t['count'], $t['groups'], $me, $part, $salts[ $me ], $names[ $me ] ), true );
	check( "grouped #{$i} a wrong name isn't", lunaspin_entry_in_group( $t['group'], $t['count'], $t['groups'], $me, $part, $salts[ $me ], $names[0] ), false );
	check( "grouped #{$i} a wrong place isn't", lunaspin_entry_in_group( $t['group'], $t['count'], $t['groups'], $me - 1, $part, $salts[ $me ], $names[ $me ] ), false );
}
foreach ( array( array( 'mode' => 'pick', 'list' => 'public', 'group' => 1000 ), array( 'mode' => 'pick', 'list' => 'private', 'group' => 1 ), array( 'mode' => 'pick', 'list' => 'private', 'group' => 65537 ), array( 'mode' => 'pick', 'list' => 'private', 'group' => '1000' ) ) as $bad ) {
	try {
		lunaspin_check_rules( $bad );
		check( 'refuses ' . json_encode( $bad ), 'accepted', 'refused' );
	} catch ( LunaSpin_Error $e ) {
		$pass++;
	}
}
foreach ( $v['words'] as $i => $t ) {
	check( "randomWord #{$i}", bin2hex( lunaspin_random_word( hex2bin( $t['output'] ), $t['index'] ) ), $t['word'] );
}
foreach ( $v['uniform'] as $i => $t ) {
	check( "uniformInt #{$i} (n={$t['n']})", (string) lunaspin_uniform_int( hex2bin( $t['word'] ), (int) $t['n'] ), $t['value'] );
}
foreach ( $v['spins'] as $i => $t ) {
	$lock = lunaspin_lock_spin( $t );
	check( "spin #{$i} list", $lock['listFp'], $t['listFp'] );
	check( "spin #{$i} rules", $lock['rulesFp'], $t['rulesFp'] );
	check( "spin #{$i} seed", $lock['seed'], $t['seed'] );
	check( "spin #{$i} result", lunaspin_result_indexes( $t['output'], $t['rules'], count( $t['names'] ) ), $t['result'] );
}
foreach ( $v['teams'] as $i => $t ) {
	check( "teams #{$i}", lunaspin_teams_of( $t['order'], $t['teams'] ), $t['out'] );
}
foreach ( array( array( 'mode' => 'shuffle', 'list' => 'private' ), array( 'mode' => 'pick-many', 'count' => 1 ), array( 'mode' => 'weighted' ), array( 'mode' => 'teams', 'teams' => 3, 'list' => 'private' ), array( 'mode' => 'teams', 'teams' => 1 ), array( 'mode' => 'teams', 'teams' => 51 ), array( 'mode' => 'teams' ) ) as $bad ) {
	try {
		lunaspin_check_rules( $bad );
		check( 'refuses ' . json_encode( $bad ), 'accepted', 'refused' );
	} catch ( LunaSpin_Error $e ) {
		$pass++;
	}
}

// 1M-name lists (Nov 2026): picking keeps only the swapped positions; the result must not change
function full_pick_many( string $output_hex, int $n, int $count ): array {
	$out = lunaspin_from_hex( $output_hex, 32 );
	$a   = range( 0, $n - 1 );
	for ( $i = 0; $i < $count; $i++ ) {
		$j       = $i + lunaspin_uniform_int( lunaspin_random_word( $out, $i ), $n - $i );
		$t       = $a[ $i ];
		$a[ $i ] = $a[ $j ];
		$a[ $j ] = $t;
	}
	return array_slice( $a, 0, $count );
}
foreach ( array( '00', 'ab', 'ff' ) as $o ) {
	foreach ( array( array( 2, 2 ), array( 37, 10 ), array( 1000, 100 ), array( 10000, 10000 ), array( 250000, 100 ) ) as $nc ) {
		check( "sparse pickMany {$o} n={$nc[0]} count={$nc[1]}", lunaspin_pick_many_indexes( str_repeat( $o, 32 ), $nc[0], $nc[1] ), full_pick_many( str_repeat( $o, 32 ), $nc[0], $nc[1] ) );
	}
}
$big = array();
for ( $i = 0; $i < LUNASPIN_MAX_ENTRIES; $i++ ) {
	$big[] = 'entrant' . $i;
}
$t0   = microtime( true );
$lock = lunaspin_lock_spin( array( 'names' => $big, 'rules' => array( 'mode' => 'pick-many', 'count' => 100, 'list' => 'public', 'title' => 'Big' ), 'salt' => str_repeat( '11', 32 ) ) );
$res  = lunaspin_result_indexes( str_repeat( 'cd', 32 ), $lock['rules'], count( $big ) );
check( 'a million names: 100 different winners', count( array_unique( $res ) ), 100 );
echo '(a million names locked and picked in ' . round( microtime( true ) - $t0, 1 ) . " s)\n";
try {
	lunaspin_lock_spin( array( 'names' => array_slice( $big, 0, LUNASPIN_MAX_ORDERED + 1 ), 'rules' => array( 'mode' => 'shuffle', 'list' => 'public', 'title' => '' ), 'salt' => str_repeat( '11', 32 ) ) );
	check( 'shuffle over 10,000 refused', 'accepted', 'refused' );
} catch ( LunaSpin_Error $e ) {
	$pass++;
}

echo "php: {$pass} passed, {$fail} failed" . ( $has_nfc ? '' : ' (no intl: NFC cases skipped)' ) . "\n";
exit( $fail ? 1 : 0 );
