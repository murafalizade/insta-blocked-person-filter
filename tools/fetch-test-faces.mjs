// Downloads the public-domain portraits the tests run against into test-faces/.
// Two photographs of one person plus two other people is the minimum needed to
// show that cosine similarity actually separates identities.
import { mkdir, writeFile } from 'node:fs/promises';

const DIR = 'test-faces';
const SOURCES = {
  // Wikimedia Commons. The three White House portraits are public domain as US
  // federal works; the Merkel photograph is CC BY-SA 4.0 by Raimond Spekking and
  // is attributed in the README. See the licence table there before reusing any
  // of these images outside the test suite.
  'obama_a.jpg': 'President_Barack_Obama.jpg',
  'obama_b.jpg': 'Barack_Obama_addresses_joint_session_of_Congress_2009-02-24.jpg',
  'biden.jpg': 'Joe_Biden_presidential_portrait.jpg',
  'merkel.jpg': 'Angela_Merkel_2019_cropped.jpg',
};

await mkdir(DIR, { recursive: true });

for (const [name, remote] of Object.entries(SOURCES)) {
  const url = `https://commons.wikimedia.org/wiki/Special:FilePath/${remote}?width=900`;
  const response = await fetch(url, { headers: { 'user-agent': 'insta-face-filter-tests/0.1' } });
  if (!response.ok) throw new Error(`${name}: ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  await writeFile(`${DIR}/${name}`, bytes);
  console.log(`${name}  ${(bytes.length / 1024).toFixed(0)} KB`);
}
