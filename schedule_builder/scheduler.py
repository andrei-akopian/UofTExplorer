from __future__ import annotations

from typing import Callable


class Timeframe:
    times: list[Block]
    SLOTS_PER_HOUR: int
    SLOT_MINUTES: int
    SLOTS_PER_DAY: int

    def __init__(self):
        self.times = []

    def gets(self, t: str) -> list[Block]:
        raise NotImplementedError


class TimeWeek(Timeframe):
    SLOTS_PER_HOUR = 6
    SLOT_MINUTES = 10
    SLOTS_PER_DAY = 24 * SLOTS_PER_HOUR

    def __init__(self, slot_minutes: int = SLOT_MINUTES):
        if slot_minutes not in {10, 60}:
            raise ValueError("Time slots must be either 10 or 60 minutes.")
        super().__init__()
        self.SLOT_MINUTES = slot_minutes
        self.SLOTS_PER_HOUR = 60 // slot_minutes
        self.SLOTS_PER_DAY = 24 * self.SLOTS_PER_HOUR
        for i in range(5 * self.SLOTS_PER_DAY + 1):
            minute_of_day = (i % self.SLOTS_PER_DAY) * self.SLOT_MINUTES
            self.times.append(
                Block(
                    name=(
                        f"{i // self.SLOTS_PER_DAY} | "
                        f"{minute_of_day // 60:02d}:{minute_of_day % 60:02d}"
                    )
                )
            )

    def gets(self, t: str) -> list[Block]:
        day = int(t[0])
        start_hour = int(t[1:3])
        end_hour = int(t[3:5])
        return self.get_minutes(day, start_hour * 60, end_hour * 60)

    def get_minutes(self, day: int, start: int, end: int) -> list[Block]:
        if (
            not 0 <= day < 5
            or not 0 <= start < end <= 24 * 60
            or start % self.SLOT_MINUTES
            or end % self.SLOT_MINUTES
        ):
            raise ValueError("Meeting times must be 10-minute intervals on weekdays.")
        day_offset = day * self.SLOTS_PER_DAY
        start_slot = start // self.SLOT_MINUTES
        end_slot = end // self.SLOT_MINUTES
        return self.times[day_offset + start_slot : day_offset + end_slot]

    def __str__(self):
        output = []
        days = ['M', 'T', 'W', 'H', 'F']
        stamp = " ".join([f"{k :02d}" for k in range(7, 22)])
        for i in range(len(days)):
            output.append(days[i])
            output.append(stamp)
            row = []
            for hour in range(7, 22):
                start = i * self.SLOTS_PER_DAY + hour * self.SLOTS_PER_HOUR
                if any(
                    block.is_active
                    for block in self.times[start : start + self.SLOTS_PER_HOUR]
                ):
                    row.append("##")
                else:
                    row.append("__")
            output.append(" ".join(row))
        return "\n".join(output)


class Block:
    name: str
    is_active: bool
    usages: list[Section]

    def __init__(self, name: str, is_active: bool = False, usages: list[Section] | None = None):
        self.name = name
        self.is_active = is_active
        self.usages = usages if usages is not None else []

    def __str__(self):
        return self.name

    def activate(self, caller: Section):
        self.is_active = True
        for section in self.usages:
            if section is caller:
                continue
            section.add_conflict()

    def deactivate(self, caller: Section):
        self.is_active = False
        for section in self.usages:
            if section is caller:
                continue
            section.remove_conflict()


class Section:
    name: str
    blocks: list[Block]
    conflicts: int
    usages: list[Group]
    def __init__(self, name: str, blocks: list[Block] | None = None, conflicts: int = 0,
                 usages: list[Group] | None = None):
        self.name = name
        self.blocks = blocks if blocks is not None else []
        self.conflicts = conflicts
        self.usages = usages if usages is not None else []
        for block in blocks:
            block.usages.append(self)

    def __str__(self):
        return self.name

    def add_conflict(self):
        if self.conflicts == 0:
            for group in self.usages:
                group.remove_avail()
        self.conflicts += 1

    def remove_conflict(self):
        self.conflicts -= 1
        if self.conflicts == 0:
            for group in self.usages:
                group.add_avail()

    def add_block(self, block: Block):
        assert block not in self.blocks
        self.blocks.append(block)
        block.usages.append(self)
        if block.is_active:
            self.add_conflict()


class Group:
    name: str
    sections: list[Section]
    num_available: int
    is_assigned: bool
    def __init__(self, name: str, sections: list[Section] = None, is_assigned: bool = False):
        self.name = name
        self.sections = sections if sections is not None else []
        self.num_available = sum(1 for x in self.sections if x.conflicts == 0)
        self.is_assigned = is_assigned
        for sec in sections:
            sec.usages.append(self)

    def __str__(self):
        return self.name

    def add_avail(self):
        self.num_available += 1

    def remove_avail(self):
        self.num_available -= 1

    def add_section(self, section: Section):
        assert section not in self.sections
        self.sections.append(section)
        section.usages.append(self)
        if section.conflicts == 0:
            self.add_avail()

    def assign(self, sec: Section) -> bool:
        """
        :param sec: the target section to assign
        :return: whether the assignment caused dead-conflict
        """
        if sec.conflicts > 0:
            return True

        self.is_assigned = True
        for block in sec.blocks:
            block.activate(sec)

        #TODO: check dead-conflict
        return False

    def unassign(self, sec: Section) -> bool:
        """
        :param sec: the target section to unassign
        :return: the unassignment was successful
        """
        if not self.is_assigned:
            return False

        self.is_assigned = False
        for block in sec.blocks:
            block.deactivate(sec)

        return True


class Schedule:
    """
    A schedule/assignment of groups to sections
    Use Schedule.load() before Block-dependent methods!
    Use Schedule.unload() after Block-dependent methods to clean-up!
    """
    timeframe: Timeframe
    assignment: dict[str, Section]
    def __init__(self, timeframe: Timeframe, assignment: dict[str, Section] = None):
        self.timeframe = timeframe
        self.assignment = assignment if assignment is not None else {}

    def __str__(self):
        return str(self.timeframe)

    def load(self, reconstructs: bool = False) -> bool:
        if reconstructs:
            temp = []
            for block in self.timeframe.times:
                temp.append(Block(name=block.name, is_active=False, usages=block.usages))
            self.timeframe = Timeframe()
            self.timeframe.times = temp
        else:
            if any(block.is_active for block in self.timeframe.times):
                print("ERROR: cannot load schedule on active blocks. Use reconstructs=True to force clean blocks.")
                return False
        for section in self.assignment.values():
            for block in section.blocks:
                block.activate(section)
        return True

    def unload(self):
        for section in self.assignment.values():
            for block in section.blocks:
                if block.is_active:
                    block.deactivate(section)
                else:
                    print("WARNING: trying to deactivate inactive Block")


class Solver:
    frame: Timeframe
    sections: list[Section]
    groups: list[Group]

    def __init__(self, frame: Timeframe, sections: list[Section], groups: list[Group]):
        self.frame = frame
        self.sections = sections
        self.groups = groups

    def solve(self) -> list[Schedule]:
        raise NotImplementedError


class SolverAll(Solver):
    def solve(
        self,
        max_results: int | None = None,
        schedule_filter: Callable[[Schedule], bool] | None = None,
        max_examined: int | None = None,
    ):
        result: list[Schedule] = []
        self.truncated = False
        self.examined = 0
        queue: list[Group] = self.groups.copy()
        queue.sort(key=lambda x: x.num_available, reverse=True)

        self._solve(
            queue, result, {}, max_results, schedule_filter, max_examined
        )

        return result

    def _solve(
        self,
        queue: list[Group],
        result: list[Schedule],
        ass: dict[str, Section | None],
        max_results: int | None,
        schedule_filter: Callable[[Schedule], bool] | None,
        max_examined: int | None,
    ):
        if len(queue) == 0:
            if max_examined is not None and self.examined >= max_examined:
                self.truncated = True
                return
            self.examined += 1
            schedule = Schedule(self.frame, ass.copy())
            if schedule_filter is not None and not schedule_filter(schedule):
                return
            if max_results is not None and len(result) >= max_results:
                self.truncated = True
                return
            result.append(schedule)
            return

        curr_group = queue.pop()

        for sec in curr_group.sections:
            if self.truncated:
                break
            conflicted = curr_group.assign(sec)
            ass[curr_group.name] = sec
            if not conflicted:
                self._solve(
                    queue,
                    result,
                    ass,
                    max_results,
                    schedule_filter,
                    max_examined,
                )
            curr_group.unassign(sec)
            ass[curr_group.name] = None

        queue.append(curr_group)


def test1():
    week = TimeWeek()

    query_sections = {
        'CSC1': ['00912', '20912'],
        'CSC2': ['01314', '21314'],
        'MAT1': ['00912', '30912'],
        'MAT2': ['10912', '40912'],
        'PHY1': ['01214', '41214'],
        'PHY2': ['11314', '41314']
    }
    SECTIONS: dict[str, Section] = {}
    for section in query_sections:
        blocks = []
        for chunk in query_sections[section]:
            blocks.extend(week.gets(chunk))
        SECTIONS[section] = Section(section, blocks)

    query_groups = {
        'CSC': ['CSC1', 'CSC2'],
        'MAT': ['MAT1', 'MAT2'],
        'PHY': ['PHY1', 'PHY2']
    }
    GROUPS = {}
    for group in query_groups:
        group_sections = [SECTIONS[sec] for sec in query_groups[group]]
        GROUPS[group] = Group(group, group_sections)

    sol = SolverAll(week, list(SECTIONS.values()), list(GROUPS.values()))
    schedules = sol.solve()

    return schedules