// gocryptfs extpass helper: the random, root-only UNIX socket carries the password in memory.
import net from 'node:net';
const socket = net.createConnection(process.argv[2]);
socket.setTimeout(10000, () => process.exit(1));
socket.on('data', data => process.stdout.write(data));
socket.on('end', () => process.exit(0));
socket.on('error', () => process.exit(1));
