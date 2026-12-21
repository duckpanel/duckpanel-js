<script>
  import { initDuckpanel } from '../src';
  const client = initDuckpanel({ key: 'test', endpoint: 'http://localhost/ingest' });
</script>

<p>{typeof client.track}</p>
