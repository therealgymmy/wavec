import { Component, type ReactNode } from 'react';
import { trackError } from './diagnostics';
import { Pressable, StyleSheet, Text, View } from 'react-native';

/** Last-resort boundary: a startup/render throw shows a message + retry
 *  instead of a silent crash to the home screen. */
export class ErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error('WaveC crashed:', error);
    trackError('error.boundary', error);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <View style={styles.root}>
        <Text style={styles.title}>WaveC hit a snag</Text>
        <Text style={styles.body} selectable>{String(this.state.error.message || this.state.error)}</Text>
        <Pressable style={styles.button} onPress={() => this.setState({ error: null })}>
          <Text style={styles.buttonText}>Try again</Text>
        </Pressable>
      </View>
    );
  }
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#17100C', alignItems: 'center', justifyContent: 'center', padding: 28, gap: 14 },
  title: { color: '#FFF4E0', fontSize: 20, fontWeight: '700' },
  body: { color: 'rgba(255,244,224,0.7)', fontSize: 14, lineHeight: 20, textAlign: 'center' },
  button: { backgroundColor: '#E8842C', borderRadius: 999, paddingHorizontal: 26, paddingVertical: 14, minHeight: 48, justifyContent: 'center' },
  buttonText: { color: '#17100C', fontWeight: '700' },
});
