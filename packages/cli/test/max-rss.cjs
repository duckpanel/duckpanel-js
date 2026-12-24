process.on('exit', () => console.error('maxRSS', process.resourceUsage().maxRSS));
