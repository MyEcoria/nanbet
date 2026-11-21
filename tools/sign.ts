import { tools } from 'nanocurrency-web';

const privateKey = process.env.NANO_PRIVATE_KEY;
const data = process.argv[2] || process.env.SIGN_MESSAGE;

if (!privateKey) {
  console.error('Error: NANO_PRIVATE_KEY environment variable is required.');
  process.exit(1);
}

if (!data) {
  console.error('Usage: NANO_PRIVATE_KEY=<hex> bun run tools/sign.ts "<message>"');
  process.exit(1);
}

const signature = tools.sign(privateKey, data);
console.log(signature);
