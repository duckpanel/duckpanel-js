import { Pressable, StyleSheet, Text, View } from 'react-native';

/** The one screen: pressing the button throws, so a build can be made to report an error. */
export default function Index() {
  const boom = () => {
    throw new Error('the fixture threw');
  };
  return (
    <View style={styles.screen}>
      <Text style={styles.title}>duckpanel fixture</Text>
      <Pressable style={styles.button} onPress={boom}>
        <Text style={styles.buttonText}>Throw</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 16 },
  title: { fontSize: 20 },
  button: { backgroundColor: '#1e7d5a', paddingHorizontal: 24, paddingVertical: 12, borderRadius: 8 },
  buttonText: { color: '#fff', fontSize: 16 },
});
