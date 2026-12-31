import { describe, expect, it } from 'vitest';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { seededRandom } from '../../tests/support/generated-runs.ts';
import { countTo, findValues } from './find-values.ts';
import { valuesOf } from './hidden-values.ts';
import { readEscapes } from './read-escapes.ts';
import { RedactionError, hideSecrets, redact } from './redact.ts';

const TIME = '2026-11-29T10:15:42.1234567Z ';
const [first, second] = [fakeSecrets.password(), fakeSecrets.password()];

/**
 * In an example, `①` and `②` are passwords. The first line shows them in a form that the patterns
 * know. On the other lines, what is between « and » must be hidden and the rest must stay, both
 * before that first line and after it.
 */
function expectOtherLines(example: string): void {
  const [line = '', ...others] = example
    .replaceAll('①', first)
    .replaceAll('②', second)
    .split(' | ');
  const written = others.map((other) => other.replace(/[«»]/g, ''));
  const hidden = others.map((other) => other.replace(/«[^»]*»/g, '¤'));
  const anyKind = (text: string) => text.replace(/\[REDACTED:[a-z-]+\]/g, '¤');
  const shown = (lines: string[]) =>
    anyKind(redact(lines.map((text) => TIME + text).join('\n')).text).split(
      '\n',
    );
  const expected = hidden.map((text) => TIME + anyKind(text));

  expect(shown([line, ...written]).slice(1)).toEqual(expected);
  expect(shown([...written, line]).slice(0, -1)).toEqual(expected);
}

describe('redact: a value hidden once is hidden on every line', () => {
  it.each([
    // The value, also inside a longer word, without its quotes and without the scheme before it.
    '+ export API_PASSWORD=① | curl -u deploy:«①» https://r | mysql -p«①»x',
    'DB_PASSWORD="①" | say "«①»"',
    String.raw`"env": "{\"password\":\"①\"}" | -p «①»`,
    'token: "Bearer ①" | -p «①» | -p «Bearer ①»',
    'token: Bearer "①" | -p «①»',
    'token: Bearer ① | -p «①»',
    'password="Bearer abc12))" | -p «Bearer abc12))» x | -p «Bearer abc12» x',
    'https://deploy:①@example.com | -p «①»',
    'echo "::add-mask::①" && npm test | -p «①» | npm test',
    // The long and the short form, because a password can end in ")".
    'password=①, user=x | -p «①»',
    '(password=①)) | -p «①))» x | -p «①») x | -p «①» x',
    '(password=abcdef!)) | -p «abcdef!))» x | -p «abcdef!)» x | -p abcdef! x',
    '{"cmd":"x --password=①"} | -p «①»',
    String.raw`{"cmd":"x --password=\u0022①)\u0022"} | -p «①)» | -p «①»`,
    // Up to the first "&", and up to the first "@" of a URL.
    'GET /?token=①&page=2 | -p «①» | page=2',
    'GET /?token=①&page=2&sort=up HTTP/1.1 200 | -p «①» | page=2&sort=up HTTP/1.1',
    'GET /?token=abcdef1&page=2 | -p abcdef1',
    'GET /?token=abcdefg1&page=2 | -p «abcdefg1»',
    'password=①&& ./deploy.sh | -p «①» | ./deploy.sh',
    'https://x:①&y@example.com/@shop | -p «①» | -p «①&y»',
    'postgres://x:①@db.example.com/shop?user=a@b | -p «①» | at db.example.com',
    'tokens: ["①&page=2"] | -p «①» | page=2',
    String.raw`curl https://r/?token=①\&page=2 | -p «①» | page=2`,
    String.raw`{"url":"/?token=①\\u0026page=2"} | -p «①» | page=2`,
    'https://x:①@npm.example.com/@shop/ui | -p «①» | npm.example.com',
    'password=abcdefg1@home99 | abcdefg1 | «abcdefg1@home99»',
    '::add-mask::①&② | -p «①&②» | -p ①',
    'echo "::add-mask::①&②" && npm test | -p «①» | npm test',
    // Only the first word of an unquoted value that goes on to the end of the line.
    'export API_KEY=①== && ./deploy.sh | -p «①==» | ./deploy.sh',
    'export API_KEY=①== ./deploy.sh | -p «①==» | ./deploy.sh',
    'token: Bearer ① (expired) x | -p «①» | (expired) x',
    'DB_PASSWORD=① : connection refused | -p «①» | connection refused',
    'password=(① ./deploy.sh now | -p «(①» | ./deploy.sh now',
    'passwords: ["①", "x y"] | got «["①", "x y"]»',
    'password="abc1: ①" | got «abc1: ①»',
    // At least 8 characters, without the quotes. An emoji is one.
    'password: abc1234 | abc1234',
    'password: "abc1234" | "abc1234"',
    '--password=abc1234"} | abc1234"}',
    'password: 🔑🔑🔑🔑🔑🔑🔑 | 🔑🔑🔑🔑🔑🔑🔑',
    'password: 🔑🔑🔑🔑🔑🔑🔑🔑 | «🔑🔑🔑🔑🔑🔑🔑🔑»',
  ])('GR-001: %s', expectOtherLines);

  it.each([
    // A phrase, whose first word ends in ":" or that stands in brackets, and a name before a value.
    'refresh token: ConnectionError: refused by 10.0.0.5 | ConnectionError: refused by 10.0.0.5',
    'Authorization: Error: connect-timeout to 10.0.0.5 | Error: connect-timeout to 10.0.0.5',
    '::add-mask::Error: my ① | «Error: my ①»',
    '+ master_password = (generated-later by apply) | id = (generated-later by apply)',
    'credentials: private_api_key = ① | private_api_key is wrong',
    // A word for "no value", the name of a secret and a reference to a variable.
    'password: "********", | ********',
    'API_TOKEN="Bearer undefined" | undefined is not a function',
    '--token NPM_TOKEN | NPM_TOKEN is not set',
    '::add-mask::NPM_TOKEN | NPM_TOKEN is not set',
    'password="$NPM_TOKEN" | -p $NPM_TOKEN',
    'password=$DB2_PASSWORD, | -p $DB2_PASSWORD',
    'token: ${NPM_TOKEN}, | -p ${NPM_TOKEN}',
    'password=$env:NPM_TOKEN | -p $env:NPM_TOKEN',
    'password=%NPM_TOKEN% | -p %NPM_TOKEN%',
    '::add-mask::${{ secrets.NPM_TOKEN }} | with ${{ secrets.NPM_TOKEN }}',
    'password=$X7K2M9QW | -p «$X7K2M9QW»',
    'password=$MYPASS2, | -p «$MYPASS2»',
    // A plain word, but not after ::add-mask::. Text after it makes it another value.
    'DB_PASSWORD: postgres, | role "postgres" does not exist',
    'GET /?token=postgres&user=admin | role postgres | «postgres&user=admin»',
    'https://x:postgres@example.com/@shop/ui | role postgres',
    'tokens: ["MY_SECRET_PASS","$MY_PASS","undefined","abc1234"] | MY_SECRET_PASS $MY_PASS undefined abc1234',
    'secrets: {"a_token":"MY_SECRET_PASS","b_token":"$MY_PASS","c_token":"undefined","d_token":"abc1234"} | MY_SECRET_PASS $MY_PASS undefined abc1234',
    'token: Error: password=postgres | role postgres',
    'echo "::add-mask::password=postgres" | role postgres',
    'secrets: [{"name":"region","value":"us-east-1"}] | in us-east-1',
    'API_KEYS=①,② | -p ① | -p ②',
    'DB_PASSWORD: (unauthorized) | (unauthorized)',
    'Failed to get token: (Connection refused (os error 111)) | Connection refused (os error 111)',
    'Failed to get token: (Error: connection refused, code 111) | Error: connection refused',
    'tokens = [(known after apply)] | (known after apply)',
    'Authorization: [Error: connection refused] | Error: connection refused',
    'Failed to get token: ECONNREFUSED | connect ECONNREFUSED',
    'password: postgresdatabase | «postgresdatabase»',
    'password: postGres | «postGres»',
    '::add-mask::postgres | role "«postgres»" does not exist',
    'password: ........ | ........',
    // The time at the start of a line, and a marker that the log already had.
    'password: 2026-11-29 | on «2026-11-29»',
    'password: secret-variable | [REDACTED:secret-variable] «secret-variable»',
    "'pwd=[REDACTED:jwt]①' | [REDACTED:jwt] | x [REDACTED:jwt]«①»",
  ])('GR-001: what is not a secret stays: %s', expectOtherLines);

  it.each([
    // Every item of a list, also inside quotes.
    "passwords: ['x: y', '①', '②'], user: deploy-bot | -p «①» | -p «②» | deploy-bot is here",
    'passwords: [ ① ] | -p «①»',
    'export TOKENS=(①) && ./deploy.sh | -p «①» | ./deploy.sh',
    String.raw`"tokens": "[\"①\",\"②\"]" | -p «①» | -p «②»`,
    'tokens: [ [ 1 ], ["①"], [②] ] | -p «①» | -p «②»',
    String.raw`tokens: ["[\"①\"]"] | -p «①»`,
    String.raw`::add-mask::["[\"[\\\"①\\\"]\"]"] | -p «①»`,
    'tokens: [{"user":"deploy-bot"},"①"] | -p «①» | deploy-bot is here',
    '{"tokens":["①"],"msg":"Error: x"} | -p «①» | Error: x',
    'credentials: [{"user": "deploy-bot"}, "①"] | -p «①» | deploy-bot is here',
    'API_TOKENS=["①"]: not a valid value | -p «①» | not a valid value',
    "tokens: [ { env: [] }, '①' ] | -p «①»",
    'map[Authorization:[①],msg:Error: x] | -p «①» | Error: x',
    '{"Authorization":["Error: x","Bearer ①"]} | -p «①»',
    'Authorization: Bearer [①] x | -p «①»',
    'token: ("①"): credentials: {"id":"②","msg":"a: b"} | -p «①» | «{"id":"②","msg":"a: b"}»',
    // In an object, only what has the name of a secret, at any depth.
    'credentials: {"user":"deploy-bot","password":"①","db":{"tokens":["②"]}} | -p «①» | -p «②» | "user":"deploy-bot"',
    'credentials: [{"user":"deploy-bot","password":"①"}] | -p «①» | deploy-bot is here',
    `DB_CREDENTIALS='{"user":"deploy-bot","password":"①"}' | -p «①» | deploy-bot is here`,
    String.raw`"SecretString": "{\"username\":\"deploy-bot\",\"password\":\"①\"}" | -p «①» | deploy-bot is here`,
    'secrets: {"a_tokens":["①"],"b_tokens":["②"],"id":7} | -p «①» | -p «②»',
    // The credential of an Authorization header, also in a list, but not the pairs of a scheme.
    '> Authorization: Bearer ① status=401 | -p «①» | status=401 ok',
    'map[Authorization:[Bearer ①] X-Api-Key:[②] User-Agent:[agent-12345]] | -p «①» | -p «②» | agent-12345 x',
    '{"Authorization":["Bearer ①","Bearer Bearer ②"]} | -p «①» | -p «②»',
    '{Authorization=Bearer ①,User-Agent=agent-12345} | -p «①» | agent-12345 x',
    'Authorization: Bearer abc1234 status=401 | got «abc1234 status=401» | status=401',
    String.raw`{"Authorization":["Digest username=\"deploy-bot\"","realm=\"abcdefg1\"","Bearer ②"]} | -p «②» | deploy-bot is here | realm=\"abcdefg1\"`,
    '["Authorization: Bearer ①", "x"] | -p «①» | -p Bearer «①»',
    '+ curl -H Authorization: Bearer ①","x":"y z" | -p «①» | "x":"y z"',
    '+ curl -H Authorization: ①" --user=deploy-bot | -p «①» | deploy-bot is here',
    '+ curl -H Authorization: Bearer "①",x y | -p «①» | x y',
    'Authorization: Bearer Bearer ① x | -p «①»',
    '{"name":"Authorization","value":"Bearer ①"} | -p «①»',
    String.raw`{\"name\": \"Authorization\", \"value\": \"ApiKey ①\"} | -p «①» | ApiKey is wrong`,
    "{ name: 'Authorization', about: 'for the registry', value: 'ApiKey ①' } | -p «①» | ApiKey is wrong",
    // A scheme that the pattern doesn't know. With a digit in it, it can also be a key.
    'Authorization: Api-Key-Auth ① | -p «①» | Api-Key-Auth is wrong',
    '{"Authorization":["Api-Key-Auth ①","Bearer ②"]} | -p «①» | -p «②» | Api-Key-Auth is wrong',
    'curl -H Authorization:abcdefg1 https://x.example.com | -p «abcdefg1» | to «https://x.example.com»',
    'curl -H "Authorization: abcdefg1" https://x.example.com | -p «abcdefg1» | to https://x.example.com',
    'curl -H "Authorization: Api-Key-Auth ①" https://x.example.com | -p «①» | Api-Key-Auth is wrong',
    'curl -H "Authorization: [Bearer ①]" https://x.example.com | -p «①»',
    'Authorization: abcd-efgh, x | -p «abcd-efgh»',
    'Authorization: abcd-efgh x y | -p «abcd-efgh» | x y',
    '{Authorization=①, User-Agent=agent-12345} | -p «①» | agent-12345 x',
    // Of the pairs after a scheme, only what has the name of a secret.
    'Authorization: Token token=① | -p «①»',
    'Authorization: OAuth oauth_token="①", oauth_nonce="②" | -p «①» | -p ② | oauth_nonce="②"',
    'Authorization: Digest username="deploy-bot", uri="/v2/items" | username="deploy-bot" | deploy-bot is here',
    'map[Authorization:[Digest username="deploy-bot", uri="/v2/items"]] | username="deploy-bot" | deploy-bot is here',
    'map[Authorization:[username="deploy-bot", uri="/v2/items"]] | username="deploy-bot" | deploy-bot is here',
    'Authorization: AWS4-HMAC-SHA256 SignedHeaders=host;date, Signature=0123456789 | AWS4-HMAC-SHA256 | SignedHeaders=host;date | 0123456789',
    // The secrets inside a phrase, a masked value or another value.
    'refresh token: Error: connect ECONNREFUSED api_key=① | -p «①» | Error: connect ECONNREFUSED',
    'token: Error: refresh token: Error: api_key=① | -p «①»',
    String.raw`secrets: "{\"a\":\"{\\\"password\\\":\\\"①\\\"}\"}" | -p «①»`,
    'Authorization: Error: connect to https://x:①@example.com | -p «①» | Error: connect to',
    'credentials: api_key = ① | -p «①» | api_key is wrong',
    'credentials: account_id = 1234567890 | account_id is required | 1234567890 | account_id = 1234567890',
    'credentials: account_id == 1234567890 | «account_id» is required',
    String.raw`credentials: account_id \u003d 1234567890 | account_id is required`,
    'Authorization: Error: bad header Authorization: Bearer ① | -p «①» | bad header',
    'https://x:a/?api_key=①&y@example.com | -p «①»',
    'echo "::add-mask::TOKEN=①" | -p «①»',
    "curl --data 'password=①&api_key=②' https://x | -p «①» | -p «②»",
    'secrets: [{"name":"Authorization","value":"①"}] | -p «①»',
    'pass=pass=pass=pass=pass=pass=① | -p «①»',
    '::add-mask::["①","②","postgres"] | -p «①» | -p «②» | role postgres',
    String.raw`echo "::add-mask::[\"①\",\"②\"]" | -p «①» | -p «②»`,
    '::add-mask::postgres&① | role postgres | «postgres&①»',
    "echo '::add-mask::postgres&①' | role postgres | «postgres&①»",
  ])('GR-001: what is inside a hidden text: %s', expectOtherLines);

  it.each([
    // The next field of a compact JSON line ends an unquoted value, on its own line too.
    '{"msg":"using token=①","level":"info"} | -p «①» | "level":"info"',
    '{"a":{"b":["cmd --token=①"]},"level":"info"} | -p «①»',
    '["cmd --token=①",["x"]] | -p «①» | -p «①»x',
    '["cmd --token=①",{"x":1}] | -p «①»',
    "['cmd --token=ab'①','x'] | -p «ab'①»",
    String.raw`{"log":"{\"msg\":\"x token=①,\\\"\",\"password\":\"b ②\"}\n","stream":"stdout"} | -p «①» | -p «b ②»`,
    String.raw`{\u0022msg\u0022:\u0022token=①\u0022,\u0022level\u0022:1} | -p «①»`,
    '{"cmd":"x --password=ab\'①é","level":"info"} | -p «ab\'①é»',
    '{"msg":"token: Bearer ①","level":"info"} | -p «①»',
    '{"msg":"password=(①","level":"info"} | -p «(①»',
    '{"msg":"tokens: [①]","level":"info"} | -p «①»',
    String.raw`tokens: ["①\\","②"] | -p «②»`,
    String.raw`tokens: ["①!\n","②!\nx"] | -p «①!» | -p «②!»`,
    '{"msg":"> Authorization: Bearer ①","level":"info"} | -p «①»',
    `{"msg":"${'x'.repeat(250)} ::add-mask::①","level":"info"} | -p «①»`,
    '{"url":"https://x:ab@①@example.com","by":"a@localhost"} | -p «ab@①» | example.com',
    // The first word or quoted value also counts when a quote opened before the name.
    '{"msg":"token=① was refused","level":"info"} | -p «①» | was refused',
    '{"msg":"token=ConnectionError: refused"} | ConnectionError: x',
    '{"msg":"x token: Error: x y","n":1} | Error: x y',
    `{"msg":"using token=①","cmd":"API_KEY='②' ./x.sh"} | -p «①» | -p «②» x | ./x.sh`,
    `["API_KEY='②' ./x.sh",{"cwd":"/app","msg":"pass='ab' ①"}] | -p «②» | -p «ab' ①» | /app`,
    `{"cmd":"API_KEY='②' ./x.sh"} | -p «②» | ./x.sh`,
    `sh -c "API_KEY='my ②' ./x.sh" | -p «my ②» | ./x.sh`,
    String.raw`{"cmd":"API_KEY=\"②\" ./x.sh","n":"TOKENS='[\"a\",\"①\"]' x"} | -p «②» | -p «①» | ./x.sh`,
    `["PASS='postgres' x","PASS='$API_KEY' x","PASS='API_KEY' x"] | postgres | $API_KEY | API_KEY`,
    `'secrets={"user": "x"}' | {"user": "y"}`,
    `'credentials=account_id = 1234567890' | account_id is required`,
    // A written line break or tab ends the short form.
    String.raw`{"log":"DB_PASSWORD=①\nDone"} | -p «①» | -p «①\nDone» | Done`,
    String.raw`{"log":"DB_PASSWORD=①\nError: x y"} | -p «①» | Error: x y`,
    String.raw`{"log":"DB_PASSWORD=①\r\nDone"} | -p «①»`,
    String.raw`{"log":"DB_PASSWORD=①!\tDone"} | -p «①!»`,
    String.raw`{"log":"DB_PASSWORD=①\\\\nDone"} | -p «①»`,
    String.raw`{"log":"DB_PASSWORD=①!\u000aDone"} | -p «①!»`,
    String.raw`{"log":"DB_PASSWORD=①!\\u000D\\u0009x"} | -p «①!»`,
    String.raw`{"log":"/?token=①&page=2\nDone"} | -p «①» | page=2`,
    String.raw`{"token":"①\n"} | -p «①»`,
    String.raw`{"token":"abc1: ①\nkind: Secret"} | -p «abc1: ①» | kind: Secret`,
    String.raw`{"log":"> Authorization: ①\nHost: example.com"} | -p «①» | Host: example.com`,
    String.raw`{"log":"> Authorization: ApiKey ①\nHost: x"} | -p «①» | ApiKey is wrong`,
    String.raw`{"log":"credentials: {\"password\":\"①\nx\"}"} | -p «①»`,
    String.raw`::add-mask::①\nDone | -p «①» | Done`,
    String.raw`::add-mask::postgres:\nDone | role «postgres:»`,
    String.raw`::add-mask::postgres\nDone | role «postgres»`,
    String.raw`echo "::add-mask::①\n" | -p «①»`,
    String.raw`DIR_TOKEN=D:\builds\nightly | «D:\builds»\x`,
    String.raw`token: Error: api_key=①\nDone&more | -p «①\nDone» | -p «①»\nDon`,
    // It follows the rules of a plain line that ends there.
    String.raw`token: ConnectionError:\nrefused | ConnectionError: refused`,
    String.raw`{"log":"DB_SECRET=kind: Secret\nDone"} | kind: Secret`,
    String.raw`{"log":"DB_PASSWORD=x ①\nDone"} | -p «x ①»`,
    String.raw`{"log":"DB_PASSWORD=postgres\nDone"} | role "postgres"`,
    String.raw`{"log":"DB_PASSWORD=abc1234\nDone"} | -p abc1234`,
  ])('GR-001: a value that other text follows: %s', expectOtherLines);

  it.each([
    // Either line can write the escape, and each line another one.
    String.raw`password="①&②" | {"a":"«①\u0026②»"} | {\"a\":\"«①\\\\u0026②»\"}`,
    String.raw`{"password":"①\u003C②"} | -p «①<②» | {"a":"«①\u003c②»"}`,
    String.raw`{"log":"{\"password\":\"①\\\"é②\"}\n"} | -p «①"é②» | {"a":"«①\"\u00E9②»"}`,
    String.raw`password="abcdef/🔑" | «\u0061bcde\u0066\/\uD83D\udd11»\/`,
    String.raw`{"password":"\/①"} | -p «/①» | \"«\/①»\"`,
    String.raw`{"password":"①\\ubar②"} | -p «①\ubar②» | «①\\\\ubar②» | «①\u005cubar②» | -p «①ubar②»`,
    String.raw`(password=①\\u0029 | -p «①» x | -p «①)» x`,
    // What is written like the value, though an escape reads it in another way.
    String.raw`{"password":"\\①\\"} | {"a":"«\\①»\\ x"} | -p \«①»\ x`,
    String.raw`{"password":"\"\"abc12"} | {"a":"«\"\"abc12»"} | ""abc12`,
    String.raw`password=ubeef123 | DOMAIN\«ubeef123»`,
    String.raw`password=①\\u0029\\u002c | -p «①»`,
    String.raw`{"Authorization":["Bearer ①","\u002B②"]} | -p «①» «+②»`,
    `API_KEY='abc12345=pass=' x | -p «abc12345=pass=»`,
    // What is not a secret, and a backslash in a word, which makes it one.
    String.raw`{"password":"p\u006fstgres"} | role postgres | role p\u006fstgres`,
    String.raw`{"password":"(\u0070ostgres\u0029\u002c"} | role postgres`,
    String.raw`{"password":"\u0024MY_PASS"} | -p $MY_PASS`,
    String.raw`{"password":"MY\\u005FSECRET_PASS"} | MY_SECRET_PASS`,
    String.raw`password="${String.raw`\ud83d\udd11`.repeat(7)}" | 🔑🔑🔑🔑🔑🔑🔑`,
    String.raw`password=hunter\dogs | «hunter\dogs» | «hunter\\dogs»`,
    String.raw`{"password":"hunter\u005cdogs"} | «hunter\dogs»`,
    String.raw`{"m":"tokens: [hunter\\dogs, ab]"} | «hunter\dogs»`,
    String.raw`{"log":"{\"password\":\"hunter\\\\dogs\"}"} | «hunter\dogs» | {"a":"«hunter\\dogs»"}`,
    String.raw`{"m":"tokens: [p\u006fstgres, \u0024MY_PASS, ①]"} | role postgres | $MY_PASS «①»`,
    String.raw`{"to":"jos\u00e9.silva@example.com"} | to «josé.silva@example.com»`,
    String.raw`to josé.silva@example.com | {"to":"«jos\u00e9.silva@example.com»"}`,
    // A date that a mask hides stays in the time at the start of each line.
    String.raw`::add-mask::2026\u002d11\u002d29 | on «2026-11-29» | on «2026\u002D11-29»`,
    String.raw`::add-mask::p\u006fstgres | role «postgres»`,
    // An item without quotes, up to a quote or a line break that is written as an escape.
    String.raw`{"m":"tokens: [ab\u0026cd1\u002Bef, \\u003c①]"} | -p «ab&cd1+ef» | «<①»`,
    String.raw`{"m":"map[A:1 Authorization:[Basic ①\u003d\u003d x] B:2]"} | -p «①==» | B:2`,
    String.raw`{"m":"::add-mask::[ab\u0026cd1\/x, ①]"} | «ab&cd1/x» | -p «①»`,
    String.raw`{"m":"tokens: [\n  ①,\n  \u0026②\n]"} | -p «①» n | «&②»`,
    String.raw`{"m":"tokens: [\u000a①\u000Dq=\u0022②\u0022]"} | -p «①» | q=«②»`,
  ])('GR-001: a value that is read the same: %s', expectOtherLines);

  it.each([
    // After a backslash, a colon, ":b", "\'" or "'\"", a quote can close the value or belong to it.
    String.raw`{"password":"①\\","user":"bob"} | «①»\ x | bob is here`,
    '{"password":"①:","user":"bob"} | «①:» x',
    '{"password":"①: ","user":"bob"} | «①: »x',
    String.raw`{\"password\":\"① :b\",\"user\":\"bob\"} | «① :b» x`,
    '{"password":"①:B","user":"bob"} | «①:B» x',
    String.raw`{"password":"①!\\'","user":"bob"} | «①!»\' x`,
    String.raw`{"password":"①\"a'\"","user":"bob"} | «①"a»'" x`,
    String.raw`{\u0022password\u0022:\u0022①\\\\\u0022,\u0022user\u0022:1} | «①» x`,
    String.raw`DB_PASSWORD='①\' ./deploy.sh | «①»\ x | ./deploy.sh`,
    String.raw`DB_PASSWORD='①!\'' ./deploy.sh | «①!»\' x`,
    // In an option, a header, a masked value, and with the quote before the name.
    '{"cmd":"run --password \'①:\'","level":"info"} | «①:» x',
    'curl -H "Authorization: Bearer ab, ①:" https://r/a | «ab, ①:» x | https://r/a',
    '{"Authorization":"ApiKey ab,①:","n":1} | «ab,①:» x',
    '{"Authorization":"Bearer ①: ","n":1} | «①: »x',
    'echo "::add-mask::①:"; npm test | «①:» x | ; npm test',
    `["PASS='①:' x",{"n":1}] | «①:» x`,
    '["API_KEY=①:","x"] | «①:» x',
    `'DB_PASSWORD="①:' x | «①:» y`,
    String.raw`{"cmd":"API_KEY=\"①:\" ./x.sh","n":1} | «①:» x | ./x.sh is here`,
    // The one that is as escaped as the opening quote closes the value, and also the first one.
    String.raw`{"password":"①\", ②\\","user":"bob"} | «①» x | «①", ②» x`,
    `{"password":"①:', ②:","user":"bob"} | «①:', ②:» x | ①`,
    '{"password":"①:","api_key":"[②\\"ab","n":1} | «[②"ab» x',
    // The text hidden for PWD goes on up to the end of the list, too long to look inside.
    `[['TOKEN', 'a:'], ['PWD', "b\\'"], ['DB_SECRET', '①:b'], ['X_TOKEN', '${'②'.repeat(14)}'], ${"'x', ".repeat(300)}] | «①:b» x | -p «${'②'.repeat(14)}» x`,
    // The same start as a secret that a pattern found, with another end.
    String.raw`["--secret","a:","--passwd","\"b:b","--api-key","a token='②","x"] | -p «②» x`,
    `["--password","①:","--token","${'②'.repeat(70)}==","x"] | «${'②'.repeat(70)}==» x`,
    // One in an error message, and those after it, don't.
    String.raw`{"token":"InvalidTokenError: \"db\" is down"} | InvalidTokenError: «"db"» is up`,
    String.raw`{"token":"InvalidTokenError: \"/run/db\" is down"} | InvalidTokenError: «"/run/db"» is up`,
    String.raw`{\u0022token\u0022:\u0022DbError: \\\u0022db\\\u0022 is down\u0022} | DbError: "db" is up`,
    'password="ConnectError" = "x y" | ConnectError: x',
    'Authorization: ConnectionError: " | ConnectionError: x',
    '{"token":"InvalidTokenError:","n":1} | got «InvalidTokenError:»',
    // Another secret of the line is still hidden, before such a value or after it.
    '{"password":"①:","api_key":"②","n":1} | «①:» x | -p «②» x',
    '["PASS=①:","API_KEY=②","x"] | «①:» x | -p «②» x',
    'API_KEY="②" DB_PASSWORD="①:" ./x.sh | «①:» x | -p «②» x | ./x.sh is here',
    String.raw`DB_PASSWORD='①\' API_KEY='②' ./x.sh | «①»\ x | -p «②» x | ./x.sh is here`,
    // A shorter end doesn't make a list of the whole value.
    String.raw`{"credentials":[{"name":"Authorization","value":"①: \",②"}]} | «①: ",②» x`,
    // What is not a secret stays.
    'DB_PASSWORD="postgres:" ./x.sh | role postgres',
    String.raw`DB_PASSWORD='postgres\' ./x.sh | role postgres\ x`,
    '{"password":"undefined:","user":"bob"} | undefined is not a function',
    String.raw`{"password":"NPM_TOKEN\\","user":"bob"} | NPM_TOKEN\ is not set`,
    'DB_PASSWORD="$NPM_TOKEN:" ./x.sh | -p $NPM_TOKEN',
    // The value has at least 8 characters, with the colon and without the backslash.
    '{"password":"abcd1ef:","user":"bob"} | «abcd1ef:» x',
    '{"password":"abcd1e:","user":"bob"} | abcd1e: x',
    String.raw`{"password":"abcd1efg\\","user":"bob"} | «abcd1efg»\ x`,
    String.raw`{"password":"abcd1ef\\","user":"bob"} | abcd1ef\ x`,
  ])('GR-001: a quote that can close the value: %s', expectOtherLines);

  it.each([
    ...Array.from(` "'\`)]}>,;.:&|`),
    ...['/>', '\\/>', '\\u0022', '\\u0026', '\\u003e', '\\n', '\\\\u000A'],
  ])('GR-001: a quote before %s can close the value', (after) => {
    expectOtherLines(`'token=Error: a&①:'${after}x y | «Error: a&①:» y`);
  });

  // Each § is a secret. The text hidden for one can stop at the name of the next, or inside its value.
  it.each([
    '[{"name":"DB_PASSWORD","value":"§"},{"name":"API_KEY","value":"§"},{"name":"X_TOKEN","value":"§"}]',
    '["run","--password","§","--token","§","--secret","§","x"]',
    '{"password":"§","api_key":"§","token":"§","n":1}',
    '[["Authorization","Bearer §"],["x-api-key","§"],["x-token","§"]]',
    String.raw`{"log":"{\"password\":\"§\",\"token\":\"§\",\"pwd\":\"§\"}"}`,
    'DB_PASSWORD="§" DB_PWD=x API_KEY="§" X_TOKEN="§" ./x',
    'x --password "§" --token "§" --secret="§" y',
    // The marker of a setting inside the second value hides the quote that closes it.
    '[{"name": "DB_PASSWORD", "value": "§"}, {"name": "DB_URL_SECRET", "value": "Server=db;Password=§"}, {"name": "API_KEY", "value": "§"}]',
    '["run", "--password", "§", "--secret", "https://x.io/?token=§", "--api-key", "§"]',
    // The second value can start with a quote that closes inside the third one.
    '["PGPASSWORD=§","APP_SECRET=§","JWT_TOKEN=§"]',
    'docker run -e "PGPASSWORD=§" -e "APP_SECRET=§" -e "JWT_TOKEN=§" img',
  ])('GR-001: hides each secret after an unclear quote: %s', (line) => {
    const isJson = /^[[{]/.test(line);
    const json = (text: string) => JSON.stringify(text).slice(1, -1);
    const write = (text: string) => {
      if (line.includes('\\"')) return json(json(text));
      return isJson ? json(text) : text;
    };
    // The whole value counts for the other lines, with the setting that it starts with.
    const [setting = ''] = /(?:Server|https)[^§]*/.exec(line) ?? [];
    const ends = ['a', ':', ': ', ':b', ':B', '\\', "\\'", `'"`];
    const third = `${'x'.repeat(200)}" y${fakeSecrets.password()}`;
    const visible: string[] = [];
    for (const start of ['', '#', ']', '[a, ', ', ', '"'])
      for (const [n, end] of ends.entries())
        for (const other of ends) {
          const last = ends[(n + 3) % ends.length] ?? '';
          const secrets = [first + end, setting + start + second + other];
          secrets.push(start + third + last);
          // A shell ends the text at the quote around it, so the value has the other one.
          const values = secrets.map((one) =>
            isJson ? one : one.replaceAll('"', "'"),
          );
          let next = 0;
          const own = line
            .replace(setting, '')
            .replace(/§/g, () => write(values[next++] ?? ''));
          const { text } = redact([own, ...values].join('\nx '));
          const shown = [first, second, third.slice(-20)];
          if (shown.some((one) => text.includes(one))) visible.push(own);
        }
    expect(visible).toEqual([]);
  });

  it('GR-001: a password in two of eight writings is hidden in both', () => {
    const json = (text: string) => JSON.stringify(text).slice(1, -1);
    const hex = (c: string) => `\\u00${c.charCodeAt(0).toString(16)}`;
    const gson = (text: string) => json(text).replace(/[=&'<>]/g, hex);
    const dotNet = (text: string) => json(text).replace(/[&'<>+`]/g, hex);
    const writers = [
      json,
      gson,
      dotNet,
      (text: string) => json(text).replaceAll('/', '\\/'),
      (text: string) => json(json(text)),
      (text: string) => json(dotNet(text)),
      (text: string) => dotNet(json(text)),
      (text: string) => text.replace(/[^\w@%+=:,./-]/g, '\\$&'),
    ];
    const random = seededRandom(25);
    const symbols = Array.from('!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~aB3dE6');
    for (const write of writers.slice(0, 7))
      for (const rewrite of writers)
        for (let n = 0; n < 30; n++) {
          const middle = Array.from({ length: 12 }, () => symbols[random(38)]);
          const password = `x1${middle.join('')}Z9`;
          const line = `{"password":"${write(password)}","user":"bob"}`;
          const { text } = redact(`${line}\ngot ${rewrite(password)} x`);
          expect(text, password).toMatch(/\ngot \[REDACTED:[a-z-]+\] x$/);
        }
  });

  it.each([
    '{"cmd":"x --password=①","password":"b ②","n":1} → {"cmd":"x --password=¤","password":¤,"n":1}',
    '{"msg":"token: Error: x y","n":1} → {"msg":"token: ¤","n":1}',
    // What is not a secret stays visible before each kind of field.
    '["x --token=undefined",{"n":1}] → ["x --token=undefined",{"n":1}]',
    '{"n":["x --token=null"]},["x"] → {"n":["x --token=null"]},["x"]',
    // A quote that opened inside the value doesn't end it.
    'tokens: ["①","②"] → tokens: ¤',
    'credentials: api: {"a":"①","b":"②"} → credentials: ¤',
    String.raw`tokens: [\n\"①\",\"②\"] → tokens: ¤`,
    'secrets=x(b"①","②") → secrets=¤',
    String.raw`secrets=a:\n"①","②" → secrets=¤`,
    '::add-mask::[b"①","②"] → ::add-mask::¤',
    `::add-mask::a["','","②"] → ::add-mask::¤`,
    String.raw`{"msg":"tokens: [\"①\\\\\",\"'②\"]","n":1} → {"msg":"tokens: ¤","n":1}`,
    'token="\\",{①" → token=¤',
    '{"password":"\\"},{①"} → {"password":¤}',
    // The one that the value started in does, also after a comma.
    '{"msg":"tokens: [①]","n":1} → {"msg":"tokens: ¤","n":1}',
    String.raw`{"msg":"tokens: [\u0022①\u0022]","n":1} → {"msg":"tokens: ¤","n":1}`,
    String.raw`{"msg":"tokens: [\"①\"],","n":1} → {"msg":"tokens: ¤","n":1}`,
    `['tokens: ["①"]','x'] → ['tokens: ¤','x']`,
    '{"msg":"x token=①\\",②,","n":1} → {"msg":"x token=¤","n":1}',
    // A credential in a list can start with an escape, and an empty one stays visible.
    String.raw`{"Authorization":["Bearer \/①"]} → {"Authorization":["Bearer ¤"]}`,
    String.raw`{"Authorization":["\u002B①","②"]} → {"Authorization":["¤"]}`,
    String.raw`{"log":"{\"Authorization\":[\"Bearer \\/①\"]}\n"} → {"log":"{\"Authorization\":[\"Bearer ¤\"]}\n"}`,
    String.raw`{\"Authorization\":[\"Bearer \"],\"a\":1} → {\"Authorization\":[\"Bearer \"],\"a\":1}`,
    // On its own line, a value goes on after a written line break.
    String.raw`{"log":"token=①\nDone","n":1} → {"log":"token=¤","n":1}`,
    // And after a quote that can belong to it, up to one that closes it or to the end of the line.
    '{"password":"①:","api_key":"②","n":1} → {"password":¤,"n":1}',
    String.raw`DB_PASSWORD='①\' API_KEY='②' ./x.sh → DB_PASSWORD=¤ ./x.sh`,
    'API_KEY="②" DB_PASSWORD="①:" ./x.sh → API_KEY=¤ DB_PASSWORD=¤',
    'curl -H "Authorization: Bearer ①:" -d "token=②" https://r/a → curl -H "Authorization: Bearer ¤" https://r/a',
    `["PASS='①:' x",{"n":1}] → ["PASS=¤",{"n":1}]`,
    // Or up to the end of a secret whose name is in the hidden text, and what is between them goes too.
    '[{"name":"PASS","value":"①:"},{"name":"API_KEY","type":"SecureString","value":"②"},{"name":"MODE","value":"debug"}] → [{"name":"PASS","value":¤},{"name":"MODE","value":"debug"}]',
    '[{"name": "URL_SECRET", "value": "Server=db;Password=①"}, {"name": "API_KEY", "value": "②"}, {"name": "MODE", "value": "debug"}] → [{"name": "URL_SECRET", "value": ¤}, {"name": "MODE", "value": "debug"}]',
    `['--password','①:','--api-key','②','--mode','debug'] → ['--password',¤,'--mode','debug']`,
    'DB_PASSWORD="①:" API_KEY="#②" ./x.sh → DB_PASSWORD=¤ ./x.sh',
    // The quote that opens inside a value doesn't go on after the one that closes the value.
    `["PASS=①:","API_KEY=a token='②","MODE=debug"] → ["PASS=¤","MODE=debug"]`,
    'x -e "TOKEN=①:" -e "PASSWORD=②: " -e "API_KEY=ab" -e "MODE=debug" → x -e "TOKEN=¤" -e "MODE=debug"',
    // And a value without quotes inside it ends there too.
    'A_TOKEN="①:" B_PASSWORD="x token=②: " MODE="debug" STAGE="prod" ./x → A_TOKEN=¤ STAGE="prod" ./x',
    // Unless another quote can close the value too.
    String.raw`[["password", "a token=\"①;"], ["x-api-key", "\"a\"@b\\'"], ["DB_SECRET", "②"]] → [["password", ¤]]`,
    // A second value that says "no value" stays, in quotes too.
    '[{"name":"PASS","value":"①:"},{"name":"API_KEY","value":null},{"name":"MODE","value":"debug"}] → [{"name":"PASS","value":¤,"value":null},{"name":"MODE","value":"debug"}]',
    '["--password","①:","--api-key","undefined","--token","②","x"] → ["--password",¤--api-key","undefined","--token",¤,"x"]',
  ])('GR-001: where a value ends on its own line: %s', (example) => {
    const [line = '', shown] = example
      .replaceAll('①', first)
      .replaceAll('②', second)
      .split(' → ');
    expect(redact(line).text.replace(/\[REDACTED:[a-z-]+\]/g, '¤')).toBe(shown);
  });

  it.each<[string, (list: string) => string]>([
    ['as it is', (list) => list],
    ["quoted by '", (l) => l.replace(/["']/g, (q) => `"'`.replace(q, ''))],
    ['after \\n and a letter', (list) => list.replace(/(?<=[[:])"/g, '\\n x"')],
    ['in JSON', (list) => JSON.stringify([JSON.stringify([list, 1]), 'x'])],
    ['in \\u0022', (l) => JSON.stringify(l).replaceAll('\\"', '\\u0022')],
    ['in Python', (list) => `{'a': '${list.replace(/[\\']/g, '\\$&')}','b':1}`],
  ])('GR-001: no item ends a list or an object: %s', (_, write) => {
    const marks = Array.from('!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~');
    marks.push('', '\\\\', '",', "',", ',"', ",'");
    for (const mark of marks.flatMap((a) => marks.map((b) => [a, b]))) {
      const [a, b] = [mark.join(first), mark.toReversed().join(first)];
      for (const name of ['tokens: ', 'tokens: api: ', '::add-mask::x '])
        for (const items of [[a, b, second], { a, b, c: second }]) {
          const { text } = redact(write(name + JSON.stringify(items)));
          expect(text.replace(first, second)).not.toContain(second);
        }
    }
  });

  it('GR-001: a copy keeps its own kind or gets the one of its first line, and counts', () => {
    const log = [
      `curl -u x:${first}`,
      `::add-mask::${first}`,
      `password=${first}`,
      `"password": "Sup3r ${second}"`,
      `::add-mask::x password: Sup3r ${second}!`,
    ];

    expect(redact(log.join('\n'))).toEqual({
      text: [
        'curl -u x:[REDACTED:masked-value]',
        '::add-mask::[REDACTED:masked-value]',
        'password=[REDACTED:secret-variable]',
        '"password": [REDACTED:secret-variable]',
        '::add-mask::[REDACTED:masked-value]',
      ].join('\n'),
      counts: { 'masked-value': 3, 'secret-variable': 3 },
    });
  });

  it.each([
    ['DB_PASSWORD="①:" ./x.sh', 'secret-variable'],
    ['{"Authorization":"ApiKey ab,①:","n":1}', 'authorization-header'],
    ['echo "::add-mask::①:"; npm test', 'masked-value'],
  ])('GR-001: each copy counts once, with the kind of %s', (example, kind) => {
    const line = example.replace('①', first);
    const { text, counts } = redact(`${line}\nx ab,${first}: y\nab,${first}:`);
    const [, ...copies] = text.replaceAll('ab,', '').split('\n');
    expect(copies).toEqual([`x [REDACTED:${kind}] y`, `[REDACTED:${kind}]`]);
    expect(counts).toEqual({ [kind]: 3 });
  });

  it('GR-001: a copy in JSON escapes gets one marker of the first kind, counted once', () => {
    const log = [
      String.raw`{"m":"${first}\u0026\"${second}\""}`,
      `::add-mask::${first}&"${second}`,
      String.raw`{"password":"${first}\u0026\"${second}"}`,
    ].join('\n');

    expect(redact(log)).toEqual({
      text: [
        String.raw`{"m":"[REDACTED:masked-value]\""}`,
        '::add-mask::[REDACTED:masked-value]',
        '{"password":[REDACTED:secret-variable]}',
      ].join('\n'),
      counts: { 'masked-value': 2, 'secret-variable': 1 },
    });
  });

  it('GR-001: two copies side by side keep a marker each, and both count', () => {
    const { text, counts } = redact(
      `password=${first}\npassword=${second}\n${first}${second}`,
    );

    expect(text.split('\n')[2]).toBe('[REDACTED:secret-variable]'.repeat(2));
    expect(counts).toEqual({ 'secret-variable': 4 });
  });

  it('GR-001: a copy that a pattern hides in part gets one marker, counted once', () => {
    const [value, other] = [`Sup3r ${first}`, `ab${second} -----`];
    const log = [
      `::add-mask::${value}`,
      `'API_TOKEN=${other}'`,
      `password: ${value}, ${other}`,
      `got ${value}`,
      `${other}BEGIN PRIVATE KEY-----`,
      '-----END PRIVATE KEY-----',
      'password=short',
    ];

    expect(redact(log.join('\n'))).toEqual({
      text: [
        '::add-mask::[REDACTED:masked-value]',
        "'API_TOKEN=[REDACTED:secret-variable]'",
        'password: [REDACTED:secret-variable], [REDACTED:secret-variable]',
        'got [REDACTED:masked-value]',
        '[REDACTED:private-key]',
        '[REDACTED:private-key]',
        'password=[REDACTED:secret-variable]',
      ].join('\n'),
      counts: { 'private-key': 1, 'masked-value': 2, 'secret-variable': 4 },
    });
  });

  const [begin = '', end = ''] = fakeSecrets.privateKeyLines(0);
  const marker = '[REDACTED:private-key]';

  it('GR-001: a key line counts from 8 characters, also indented and before \\r\\n, and so do its copies', () => {
    const key = ['  QU+D/bc1+/2==', '  QUJDabc1', '  QUJDab1'];
    const { text, counts } = redact(
      [...key.map((line) => `got${line}`), begin, ...key, end].join('\r\n'),
    );
    const copies = `got  ${marker}\r\ngot  ${marker}\r\ngot  QUJDab1\r\n`;
    expect(text.startsWith(copies)).toBe(true);
    expect(counts).toEqual({ 'private-key': 3 });
  });

  it('GR-001: the lines of a whole private key are hidden, and not the log after one that is cut off', () => {
    const [, line = '', ...rest] = fakeSecrets.privateKeyLines();
    const key = [begin, 'shopfrontend2 is not base64', line, ...rest].map(
      (part) => TIME + part.replace('PRIVATE KEY', 'PGP PRIVATE KEY BLOCK'),
    );

    const shown = (...lines: string[]) => redact(lines.join('\n')).text;
    expect(shown(`got ${line}`, ...key)).toContain(`got ${marker}`);
    const text = shown(`shopfrontend2 ${line}`, begin, 'shopfrontend2', ...key);
    expect(text).toContain(`shopfrontend2 ${marker}`);
    expect(shown(line, begin, line)).toContain(line);
  });

  it.each([String.raw`\n`, String.raw`\\\\r\\n`, String.raw`\u000A`, ' '])(
    'GR-001: a private key on one line with "%s" gives its lines',
    (between) => {
      const body = fakeSecrets.privateKeyLines().slice(1, -1);
      const words = ['Encrypted', 'ab/c+de', 'shopfrontend2,'];
      const key = [begin, ...words, ...body, end].join(between);
      // The cut-off key before it goes on over several lines.
      const log = [begin, `{"key":"${key}"}`, ...words, ...body].join('\n');

      expect(redact(log).text.split('\n')).toEqual([
        marker,
        `${marker}"}`,
        ...words,
        ...body.map(() => marker),
      ]);
    },
  );

  it.each([
    [String.raw`QUJ\/Dab\u002B\u003d=`, 'QUJ/Dab+=='],
    [String.raw`QUJ\\\/Dab\\u002b\\u003D=`, 'QUJ/Dab+=='],
    [String.raw`\u0051UJ\u002FDab\u0037\u005A\u004A`, 'QUJ/Dab7ZJ'],
    [String.raw`\u0051\u0055\u004a\u002f\u0044\u0061\u0062\u002b`, 'QUJ/Dab+'],
  ])('GR-001: a key line can have escapes: %s', (written, line) => {
    for (const between of ['\n', String.raw`\n`, `\n${TIME}`]) {
      const { text } = redact([begin, written, end, line].join(between));
      expect(text.endsWith(between + marker)).toBe(true);
    }
  });

  const formsOf = (log: string, maxSteps?: number) =>
    valuesOf(log, hideSecrets(log).places, countTo(maxSteps));
  const manyForms = `password="Bearer ${first}${')'.repeat(1_000)}"\n`;
  const readAgain = `password="Bearer x1\\!${')'.repeat(900)}\n`;

  it('GR-003: a value has few forms, and the limit of work counts them', () => {
    expect(formsOf(manyForms)).toHaveLength(4);
    expect(formsOf(String.raw`tokens: ["abcdefg1\n"]`)).toHaveLength(4);
    // Two parts of a text can have the same form.
    expect(formsOf(String.raw`pass=ab${first}&x\n`)).toHaveLength(3);
    expect(formsOf(String.raw`Authorization: ab${first}!\n`)).toHaveLength(2);
    // It can end at the first of these quotes, and at the end.
    expect(formsOf(`pass="${first}:" x:" y:" z:"!`)).toHaveLength(2);
    // A longer text than any password ends only once.
    expect(formsOf(`pass="${'x1'.repeat(450)}:" y`)).toHaveLength(2);
    expect(formsOf(`pass="${'x1'.repeat(550)}:" y`)).toHaveLength(1);
    // Backslashes alone are no item.
    expect(formsOf(`tokens: [${run}, ${run} , abcdefg1]`)).toHaveLength(3);
    // A list in another one counts by its items only, or its copies cost too much to search.
    const nested = '{"a_tokens":["abcdefg1",'.repeat(200);
    expect(formsOf(nested).length).toBeLessThan(300);
    expect(() => formsOf(manyForms.repeat(10), 2_500)).toThrow(/limit/);
    // A place that two patterns find counts once in the search.
    const log = 'pass=abcdefg1.\n';
    const places = Array.from({ length: 50 }, () => formsOf(log)).flat();
    expect(findValues(log, places, countTo(3_100))).toHaveLength(1);
    const simple = `password=${first},\n`.repeat(10);
    expect(() => formsOf(simple, 1_500)).toThrow(/limit/);
  });

  it.each([
    ['forms of a value', `password="Bearer ${first})"\n`.repeat(10), 4_500],
    ['tokens', `${fakeSecrets.awsAccessKey()}\n`.repeat(100), 4_000],
    ['values before &', 'pass=abcdefg1&\n'.repeat(100), 44_000],
    ['values before a quote', 'pass="abc:" x\n'.repeat(100), 36_000],
    ['simple values', `password=${first},\n`.repeat(10), 3_500],
    ['hidden texts', 'pass: ab: c d e f\n'.repeat(100), 3_000],
    ['matches', `token: Error: ${'pass=x '.repeat(1_000)}`, 15_000],
    ['characters read again', 'pass='.repeat(100), 30_000],
    ['unquoted values', `token: Error: ${'pass=x '.repeat(1_000)}`, 45_000],
    ['quoted characters read again', 'pass="'.repeat(100), 400_000],
    ['brackets of a list', `tokens: ${'['.repeat(1_000)}`, 15_000],
    ['characters of a list', `tokens: ["${'x'.repeat(5_000)}"]`, 3_000],
    ['headers inside', 'token: authorization: x","'.repeat(100), 20_000],
    ['headers in a list', `authorization:[${'"Basic x",'.repeat(500)}`, 40_000],
    ['punctuation after a value', manyForms.repeat(5), 40_000],
    ['punctuation that is read three times', readAgain.repeat(10), 250_000],
    ['values to read', 'pass=abcdefg\\!\n'.repeat(100), 40_000],
    ['read characters', `pass=${'\\u0061'.repeat(150)}\n`.repeat(10), 12_000],
    ['items', `tokens: [${String.raw`"abcdefg1\n",`.repeat(1_000)}]`, 130_000],
    ['lines of a key', `${begin}\n${'QUJDabc1\n'.repeat(500)}${end}`, 125_000],
  ])('GR-003: the limit of work counts the %s', (_, log, maxSteps) => {
    expect(() => formsOf(log, maxSteps)).toThrow(/limit/);
  });

  it('GR-003: a key line or an item of many escapes gets an answer', () => {
    const line = String.raw`\/`.repeat(5_000_000);
    const { counts } = redact([begin, line, end].join('\n'));
    expect(counts).toEqual({ 'private-key': 1 });
    expect(formsOf(`tokens: [${line}, ${first}]`).length).toBeGreaterThan(1);
  }, 30_000);

  const run = '\\'.repeat(50_000);

  it('GR-003: a long value is not read to see if it is a plain word', () => {
    const long = `pass="\\!${'x'.repeat(10_000)}"`;
    expect(() => formsOf(long, 10_000)).not.toThrow();
  });

  it('GR-003: a long run of backslashes is read once', () => {
    expect(readEscapes(`${run}!\\u0061`)).toBe(`${run}!a`);
  }, 1_000);

  it.each([
    ['quotes that never close', 'pass="'.repeat(8_500)],
    ['backslashes in a list', `tokens: [${run}`],
    ['backslashes in an item', `tokens: [a${run}/b, ${run}u002]`],
    ['backslashes in a header', `Authorization: ["a${run}b"${run}]`],
    ['backslashes after a word', `token: a: ${run}`],
    ['spaces in brackets', `token: (${' '.repeat(200_000)}a b`],
    ['spaces before a list', `::add-mask::${' '.repeat(200_000)}abc def`],
  ])('GR-003: many %s get an answer soon', { timeout: 1_000 }, (_, log) => {
    expect(() => formsOf(log, 50_000_000)).not.toThrow();
  });

  it.each([
    ['usual keys', fakeSecrets.privateKeyLines(27).join('\n')],
    ['variables', 'export DB_PASSWORD=①'],
    ['JSON', '{"level":"info","token":"①"}'],
    ['objects', 'credentials: {"user":"deploy-bot","password":"①"}'],
    ['values before a line break', String.raw`pass=①\n pass=①\n`],
    ['escapes', String.raw`{"log":"DB_PASSWORD=ab\u0026①\n","stream":"o"}`],
    ['items', String.raw`{"level":"info","tokens":["①\n","①\n"]}`],
    ['AWS key ids', String.raw`{"level":"info","tokens":["②\n","②\n"]}`],
    ['live keys', String.raw`tokens: ["sk_live_①\n","sk_live_①\n"]`],
    ['short values', 'pass=[[[[[[[\nAuthorization: a b c d e\n'.repeat(9)],
  ])('GR-003: a log full of %s stays under the limit of work', (_, text) => {
    const log = `${TIME}${text}\n`
      .repeat(1_000)
      .replaceAll('①', () => fakeSecrets.password())
      .replaceAll('②', () => fakeSecrets.awsAccessKey());
    // In 50 MB, that is 75% of the limit.
    const count = countTo(15 * log.length);
    const values = valuesOf(log, hideSecrets(log, count).places, count);
    expect(() => findValues(log, values, count)).not.toThrow();
  });

  it.each([
    'pass="①:" pass="#②"',
    '["--password","①:","--api-key","②"]',
    '{"password":"①:","Authorization":"Bearer ②"}',
    '[{"name": "DB_URL", "value": "Password=①"}, {"name": "API_KEY", "value": "②"}]',
  ])('GR-003: 20 MB of lines with %s get an answer', (line) => {
    const log = `${line}\n`
      .repeat(1_000)
      .replace(/[①②]/g, () => fakeSecrets.password().slice(-8));
    const count = countTo((1_000_000_000 / (20 * 1024 * 1024)) * log.length);
    const values = valuesOf(log, hideSecrets(log, count).places, count);
    expect(() => findValues(log, values, count)).not.toThrow();
  });

  it('GR-003: objects with two short secrets cost no more steps than now', () => {
    const lines = Array.from({ length: 1_000 }, (_, n) => {
      const digits = String(1_000 + n);
      return `token: {"pwd":"ubee${digits}","pwd":"ubed${digits}"}\n`;
    });
    const log = `\\u0061\n${lines.join('')}`;
    const count = countTo(22 * log.length);
    const values = valuesOf(log, hideSecrets(log, count).places, count);
    expect(() => findValues(log, values, count)).not.toThrow();
  });

  it.each([
    ['an open quote', `{"password":"${`${first}:" `.repeat(5_000)}`],
    ['objects', JSON.stringify(Array(5_000).fill({ password: `${first}:` }))],
    // Its copies are not compared at each quote that can close it.
    ['a long text', `pass="a" "TOKEN=${', '.repeat(15_000)}\\"]|"`.repeat(3)],
  ])('GR-003: a password with a colon, many times in %s', (_, log) => {
    const count = countTo(20 * log.length);
    const values = valuesOf(log, hideSecrets(log, count).places, count);
    expect(() => findValues(log, values, count)).not.toThrow();
  });

  it('GR-003: a very long value gets an answer', () => {
    for (const part of ['Bearer ', 'a1']) {
      const { counts } = redact(`password="${part.repeat(5_000_000)}"`);
      expect(counts).toEqual({ 'secret-variable': 1 });
    }
  }, 30_000);

  it('GR-003: fails at the limit of the search, and never shows the log', () => {
    const long = 'Q'.repeat(60_000);
    const log = `password=QQQQQQQQ\npassword=${long}\n${long}${long}`;

    expect(() => redact(log)).toThrow(RedactionError);
  }, 30_000);
});
