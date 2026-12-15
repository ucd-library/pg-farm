import {job as backupCron} from './backup.js';
import {job as shutdownCron} from './shutdown.js';
import {job as purgeTokensCron} from './purgeTokens.js';
import {job as purgeMetricsCron} from './purgeMetrics.js';
import {job as passwordRotationCron, dueJob as passwordRotationDueCron} from './password-rotation.js';

backupCron.start();
shutdownCron.start();
purgeTokensCron.start();
purgeMetricsCron.start();
passwordRotationCron.start();
passwordRotationDueCron.start();
