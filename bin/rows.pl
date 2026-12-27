# Copies Claude's output to T3 Code line by line and adds the lines that arrive on <dir>/feed between them.
# The one change to Claude's own lines: a script's row is titled with its description, not with "Run".
use strict;
use warnings;

my $dir = shift;
# Ends with Claude, not before it: its last lines must still get through.
$SIG{$_} = 'IGNORE' for qw(TERM INT HUP);
# Opened for writing too, so the feed never reports an end while no script runs.
open my $feed, '+<', "$dir/feed" or warn "rows: $!";
# Both ends hold it open by the time a line is written, so its name can go only at the end.
END { if (defined $dir) { unlink "$dir/feed"; rmdir $dir } }

sub put {
  my $at = 0;
  while ($at < length $_[0]) {
    my $n = syswrite STDOUT, $_[0], length($_[0]) - $at, $at;
    exit 0 unless defined $n;
    $at += $n;
  }
}

my $string = qr/"[^"\\]*+(?:\\.[^"\\]*+)*+"/;
sub titled {
  my ($line) = @_;
  return $line unless index($line, '"server_display_name":"t3-code-mode"') >= 0;
  my %title;
  # Quotes inside a script are escaped, so its text cannot pass for one of these keys.
  $title{$1} = $2 while $line =~ /"id":"([^"]+)","name":"mcp__t3-code-mode__run","input":\{(?:$string|[^"{}])*?"description":($string)/g;
  $line =~ s/("id":"([^"]+)","display_name":)$string(,"server_display_name":)"t3-code-mode"/$1 . ($title{$2} \/\/ '"Script"') . $3 . '"Code Mode"'/ge;
  return $line;
}

my ($rows, $lines) = ('', '');
# Whole lines only, so the two sources never mix within one.
my $flush = sub {
  my $end = rindex $_[0], "\n";
  return '' if $end < 0;
  return substr $_[0], 0, $end + 1, '';
};
while (1) {
  my $ready = '';
  vec($ready, fileno $_, 1) = 1 for \*STDIN, ($feed // ());
  next if select($ready, undef, undef, undef) < 0;
  if ($feed && vec $ready, fileno $feed, 1) {
    sysread $feed, $rows, 65536, length $rows;
    put($flush->($rows));
  }
  if (vec $ready, fileno STDIN, 1) {
    my $n = sysread STDIN, my $piece, 65536;
    last unless $n;
    $lines .= $piece;
    next if index($piece, "\n") < 0;
    put(join '', map { titled($_) } split /^/, $flush->($lines));
  }
}
put($lines) if length $lines;
