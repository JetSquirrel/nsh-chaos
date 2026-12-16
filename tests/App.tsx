// The test harness is an app only so `nsh test` runs here; the tests open the fixtures.
import { mount, Text } from "nsh";
mount(() => <Text>nsh-chaos tests</Text>);
